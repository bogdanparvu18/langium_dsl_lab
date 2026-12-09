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
        export { productLookupTarget } from './packages/language/src/rxnorm-product-search.ts';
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
    const settings = { defaultProducts: {}, release, searchUrl: 'http://127.0.0.1:8765', ...overrides };
    const document = { uri: { toString: () => uri }, languageId: 'clinical-dsl',
        get version() { return doc.version; }, getText: () => doc.getText(), offsetAt: pos => doc.offsetAt(pos),
        lineAt: line => ({ text: doc.getText().split('\n')[line] }) };
    let notifyChange;
    function replaceText(text) {
        doc = TextDocument.create(uri, 'clinical-dsl', doc.version + 1, text);
        notifyChange?.({ document });
    }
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
        CancellationTokenSource: class { token = { isCancellationRequested: false }; cancel() { this.token.isCancellationRequested = true; } dispose() {} },
        Range: class { constructor(l, c, el, ec) { this.start = { line: l, character: c }; this.end = { line: el, character: ec }; } },
        commands: {
            executeCommand: async (...args) => { calls.push(args); },
            registerCommand(name, cb) { registered.set(name, cb); return ignore(); }
        },
        window: { activeTextEditor: editor, onDidChangeActiveTextEditor: ignore, onDidChangeTextEditorSelection: ignore,
            showWarningMessage: message => notices.push(message), showQuickPick() { assert.fail('no product picker expected'); } },
        workspace: { isTrusted: true, onDidChangeTextDocument: cb => { notifyChange = cb; return ignore(); }, onDidChangeConfiguration: ignore,
            getConfiguration: () => ({ get: (key, fallback) => settings[key] ?? fallback }) }
    };
    const module = { exports: {} };
    vm.runInNewContext(bundle, { module, exports: module.exports, process, console, URL, TextEncoder, TextDecoder,
        setTimeout, clearTimeout, require: id => id === 'vscode' ? vscode : require(id) });
    const api = module.exports;
    let beforeReply;
    const previewLookup = api.registerDefaultProductTab({ subscriptions: [] }, async (params, token) => {
        requests.push(params);
        const target = api.productTargetAt(doc.getText(), doc.offsetAt(params.position));
        assert.ok(target);
        const prefix = doc.getText().slice(target.start, doc.offsetAt(params.position));
        const intent = api.productLookupTarget(prefix, settings.defaultProducts, target.kind === 'empty' ? target.medication.name : undefined);
        const item = selectedProduct && api.productCompletion({ textDocument: doc, parseResult: api.parseClinicalDocumentResult(doc.getText()) },
            target, { ...selectedProduct, lookupQuery: intent.query }, prefix);
        await beforeReply?.(item, params, token);
        return item;
    });
    return { document, patches: batches, calls, notices, requests, settings, editor, replaceText,
        eligible: calls.some(([cmd, , value]) => cmd === 'setContext' && value === true),
        peek: (commit = false, expectedRxcui) => previewLookup({ textDocument: { uri }, version: doc.version, position: { line: pos.line, character: pos.character }, commit, expectedRxcui }),
        onReply(cb) { beforeReply = cb; }, press: () => registered.get(apply)() };
}

test('direct Tab handles an empty or typed Medication and a standalone prefix without a product picker', async () => {
    for (const input of ['Medication acetaminophen: ', 'Medication Morning: TyLe', 'tyl', 'tyle', 'Medication tyle', 'Medication morning\t  : tyle']) {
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
    for (const input of ['tyle', 'Patient Person: age 30', 'Medication M: dose 2mg', '// tyle']) {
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
        const h = setup('Medication Morning: tyle', { defaultProducts: { Tylenol: product } });
        h.onReply(item => Object.assign(item.command.arguments[0], mismatch));
        await h.press();
        assert.equal(h.patches.length, 0);
        assert.ok(h.calls.every(([cmd]) => cmd !== after));
    }
});

test('immediate Tab resolves an unconfigured substance and falls back to indentation on a catalog miss', async () => {
    const drug = { ...product, name: 'Ibuprofen', display: 'Synthetic ibuprofen product', rxcui: '900007', din: '00000007', ingredientNames: ['ibuprofen'] };
    for (const input of ['ibu', 'Medication morning: ibu']) {
        const h = setup(input, {}, drug);
        await h.press();
        assert.equal(h.document.getText().split('\n')[1], 'Medication ibuprofen:');
        assert.equal(h.calls.find(([cmd]) => cmd === after)[1].din, drug.din);
    }
    const unknown = setup('nonesuch', {}, null);
    await unknown.press();
    assert.equal(unknown.patches.length, 0);
    assert.equal(unknown.calls.at(-1)[0], 'tab');
    assert.equal(unknown.calls.filter(([cmd]) => cmd === 'setContext').at(-1)[2], false);
    await unknown.press();
    assert.equal(unknown.requests.length, 1);
    assert.equal(unknown.calls.at(-1)[0], 'tab');
    const stale = setup('ibu', {}, drug);
    stale.onReply(item => { item.data.lookupQuery = 'tyl'; });
    await stale.press();
    assert.equal(stale.patches.length, 0);
    assert.equal(stale.calls.at(-1)[0], 'tab');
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

test('Tab shares an in-flight final lookup with a cold preview and only writes its confirmed DIN', async () => {
    const h = setup('tyl');
    let finish;
    const waiting = new Promise(resolve => { finish = resolve; });
    const finalDin = '00987654';
    h.onReply(async (item, params) => {
        item.data.lookupMode = 'catalog';
        item.data.regimenVerified = params.commit;
        if (params.commit) {
            assert.equal(params.expectedRxcui, product.rxcui);
            item.textEdit.newText = item.textEdit.newText.replace(product.din, finalDin);
            item.command.arguments[0].din = finalDin;
            await waiting;
        }
    });
    await h.peek();
    const confirmation = h.peek(true, product.rxcui);
    const accept = h.press();
    const secondPress = h.press();
    finish();
    await Promise.all([confirmation, accept, secondPress]);
    assert.deepEqual(h.requests.map(r => r.commit), [false, true]);
    assert.equal(h.patches.length, 1);
    assert.ok(h.document.getText().includes(finalDin));
    assert.equal(h.calls.find(([cmd]) => cmd === after)[1].din, finalDin);
});

test('a catalog cannot silently replace a fully previewed Canadian product on Tab', async () => {
    const h = setup('tyle');
    h.onReply((item, params) => {
        item.data.regimenVerified = true;
        if (params.commit) item.command.arguments[0].din = '00987654';
    });
    await h.peek();
    await h.press();
    assert.equal(h.patches.length, 0);
    assert.match(h.notices[0], /catalog product changed/);
});

test('moving to a new document revision cancels the background catalog request', async () => {
    const h = setup('ibu');
    let release, token;
    h.onReply((_item, _params, cancellation) => { token = cancellation; return new Promise(resolve => { release = resolve; }); });
    const pending = h.peek();
    assert.equal(token.isCancellationRequested, false);
    h.replaceText('aspi');
    assert.equal(token.isCancellationRequested, true);
    release();
    await pending;
    assert.equal(h.patches.length, 0);
});

test('native Tab checks the exact mass typed on the document before applying a catalog completion', async () => {
    const configured = { defaultProducts: { Example: product } };
    const item = { ...product, presentation: { strength: '500 mg', routes: ['ORAL'] } };
    for (const text of ['ex 0.5 g', 'ex 500 mg', 'ex 500mg']) {
        const h = setup(text, configured, item);
        await h.press();
        assert.equal(h.patches.length, 1, text);
        assert.ok(h.document.getText().includes('Medication acetaminophen:'));
        assert.ok(!h.document.getText().includes(text));
    }
    const wrong = setup('ex 300 mg', configured, item);
    await wrong.press();
    assert.equal(wrong.patches.length, 0);
    assert.equal(wrong.document.getText(), 'ex 300 mg');
    assert.equal(wrong.calls.at(-1)[0], 'tab');
});

test('a service failure stays quiet during preview and explicit Tab diagnoses it and can retry', async () => {
    const h = setup('tyl');
    const problem = Object.assign(new Error('Cannot reach the Scala product service.'), { data: { reason: 'catalogServiceFailure' } });
    h.onReply(() => { throw problem; });
    await assert.rejects(h.peek(), /Cannot reach/);
    assert.deepEqual(h.notices, []);
    await h.press();
    assert.deepEqual(h.notices, [problem.message]);
    assert.equal(h.calls.at(-1)[0], 'tab');
    assert.equal(h.patches.length, 0);
    h.onReply(() => {});
    await h.press();
    assert.equal(h.patches.length, 1);
});
