import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { build } from 'esbuild';
import { TextDocument } from 'vscode-languageserver-textdocument';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const require = createRequire(import.meta.url);
const bundle = (await build({
    stdin: { contents: `
        export { registerDefaultProductTab } from './packages/extension/src/extension/default-product-tab.ts';
        export { productTargetAt, parseClinicalDocumentResult } from './packages/extension/src/extension/context-help.ts';
        export { productCompletion } from './packages/language/src/rxnorm-product-completion.ts';
    `, resolveDir: root }, alias: { 'clinical-dsl-language': root + 'packages/language/src/index.ts' },
    platform: 'node', format: 'cjs', bundle: true, write: false, external: ['vscode']
})).outputFiles[0].text;

const apply = 'clinical-dsl.product.applyDefault';
const after = 'clinical-dsl.monograph.afterAcceptance';
const release = '2026-10-05';
const product = { name: 'Tylenol', ingredientNames: ['acetaminophen'], rxcui: '209459', din: '00559407', display: 'Example Canadian product', release };

function setup(input, overrides = {}, selectedProduct = product) {
    const uri = 'file:///workspace/order.clinical';
    let doc = TextDocument.create(uri, 'clinical-dsl', 1, input);
    const registered = new Map(), calls = [], batches = [], notices = [], requests = [];
    const settings = { release, searchUrl: 'http://127.0.0.1:8765', ...overrides };
    const document = { uri: { toString: () => uri }, languageId: 'clinical-dsl',
        get version() { return doc.version; }, getText: () => doc.getText(), offsetAt: pos => doc.offsetAt(pos),
        lineAt: line => ({ text: doc.getText().split('\n')[line] }) };
    function replaceText(text) { doc = TextDocument.create(uri, 'clinical-dsl', doc.version + 1, text); }
    const pos = { ...doc.positionAt(input.length), isEqual(p) { return this.line === p.line && this.character === p.character; } };
    const selection = { active: pos, isEmpty: true };
    const editor = { document, selection, selections: [selection], async edit(callback) {
        const edits = [];
        callback({ replace(range, newText) { edits.push({ range, newText }); } });
        batches.push(edits);
        replaceText(TextDocument.applyEdits(doc, edits));
        return true;
    } };
    const ignore = () => ({ dispose() {} });
    const vscode = {
        Range: class { constructor(l, c, el, ec) { this.start = { line: l, character: c }; this.end = { line: el, character: ec }; } },
        commands: {
            executeCommand: async (...args) => { calls.push(args); },
            registerCommand(name, cb) { registered.set(name, cb); return ignore(); }
        },
        window: { activeTextEditor: editor, onDidChangeActiveTextEditor: ignore, onDidChangeTextEditorSelection: ignore,
            showWarningMessage: message => notices.push(message), showQuickPick() { assert.fail('no product picker expected'); } },
        workspace: { isTrusted: true, onDidChangeTextDocument: ignore, onDidChangeConfiguration: ignore,
            getConfiguration: () => ({ get: (key, fallback) => settings[key] ?? fallback }) }
    };
    const module = { exports: {} };
    vm.runInNewContext(bundle, { module, exports: module.exports, process, console, URL, TextEncoder, TextDecoder,
        setTimeout, clearTimeout, require: id => id === 'vscode' ? vscode : require(id) });
    const api = module.exports;
    let beforeReply;
    api.registerDefaultProductTab({ subscriptions: [] }, async params => {
        requests.push(params);
        const target = api.productTargetAt(doc.getText(), doc.offsetAt(params.position));
        assert.ok(target);
        const item = api.productCompletion({ textDocument: doc, parseResult: api.parseClinicalDocumentResult(doc.getText()) },
            target, selectedProduct, doc.getText().slice(target.start, doc.offsetAt(params.position)));
        beforeReply?.(item);
        return item;
    });
    return { document, patches: batches, calls, notices, requests, settings, editor, replaceText,
        eligible: calls.some(([cmd, , value]) => cmd === 'setContext' && value === true),
        onReply(cb) { beforeReply = cb; }, press: () => registered.get(apply)() };
}

test('direct Tab handles an empty or typed Medication and a standalone prefix without a product picker', async () => {
    for (const input of ['Medication Morning: ', 'Medication Morning: TyLe', 'tyle', 'Medication tyle', 'Medication morning\t  : tyle']) {
        const h = setup(input);
        assert.ok(h.eligible, input);
        await h.press();
        assert.equal(h.patches.length, 1, 'one native editor transaction');
        assert.equal(h.requests[0].version, 1);
        const [marker, order] = h.document.getText().split('\n');
        assert.match(marker, /@rxnorm .* 209459 2026-10-05 00559407 /);
        assert.equal(order, 'Medication acetaminophen:');
        const accepted = h.calls.filter(([cmd]) => cmd === after);
        assert.equal(accepted.length, 1);
        assert.equal(accepted[0][1].din, product.din);
        assert.equal(accepted[0][1].alias, 'acetaminophen');
    }
});

test('a recognized ingredient header verifies its own default before Tab applies the order', async () => {
    const aspirin = { name: 'aspirin', ingredientNames: ['aspirin'], rxcui: '198471', din: '02150336', display: 'Aspirin fixture', release };
    const h = setup('Medication aspirin:', {}, aspirin);
    assert.ok(h.eligible);
    await h.press();
    assert.equal(h.patches.length, 1);
    assert.equal(h.calls.find(([cmd]) => cmd === after)[1].rxcui, aspirin.rxcui);
    assert.equal(h.document.getText().split('\n')[1], 'Medication aspirin:');
});

test('Tab outside a product target and ambiguous configured prefixes retain native indentation', async () => {
    const defaults = { Tylenol: product, TylenolOther: { rxcui: '9', din: '00000009' } };
    for (const input of ['tyle', 'Medication Morning: ', 'Patient Person: age 30', 'Medication M: dose 2mg', '// tyle']) {
        const h = setup(input, { defaultProducts: defaults });
        assert.equal(h.eligible, false, input);
        await h.press(); // context key may briefly lag a cursor change
        assert.equal(h.requests.length, 0);
        assert.equal(h.patches.length, 0);
        assert.equal(h.calls.at(-1)[0], 'tab');
    }
});

test('late replies after a document, cursor, release, backend or configured default change cannot edit the order', async () => {
    for (const mutate of [
        h => h.replaceText('Medication Other: '), h => { h.editor.selection = { active: { ...h.editor.selection.active, character: 0 }, isEmpty: true }; },
        h => { h.settings.release = '2026-11-02'; }, h => { h.settings.searchUrl = 'http://127.0.0.1:8769'; },
        h => { h.settings.defaultProducts = { Tylenol: { rxcui: '6', din: '00000006' } }; }
    ]) {
        const h = setup('Medication Morning: tyle');
        h.onReply(() => mutate(h));
        await h.press();
        assert.equal(h.patches.length, 0);
        assert.ok(h.calls.every(([cmd]) => cmd !== after));
    }
});

test('a mismatched server identity or release cannot trigger the acceptance command', async () => {
    for (const mismatch of [{ din: '00000007' }, { release: '2026-11-02' }, { rxcui: '7' }]) {
        const h = setup('Medication Morning: tyle');
        h.onReply(item => Object.assign(item.command.arguments[0], mismatch));
        await h.press();
        assert.equal(h.patches.length, 0);
        assert.ok(h.calls.every(([cmd]) => cmd !== after));
    }
});

test('the packaged extension reserves Tab only at supported product targets and still contributes ? help', async () => {
    const manifest = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'));
    const keys = manifest.contributes.keybindings;
    const tab = keys.find(k => k.command === apply);
    assert.equal(tab?.key, 'tab');
    for (const guard of ['editorTextFocus', 'editorLangId == clinical-dsl', 'clinicalDsl.canApplyDefaultProduct',
        '!editorReadonly', '!editorTabMovesFocus', '!inSnippetMode']) assert.ok(tab.when.includes(guard), guard);
    assert.ok(keys.some(k => k.key === 'shift+/' && k.command === 'clinical-dsl.contextHelp'));
});
