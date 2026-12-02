import assert from 'node:assert/strict';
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
        export { registerSubstancePreview } from './packages/extension/src/extension/substance-preview.ts';
        export { parseClinicalDocumentResult, productTargetAt } from './packages/extension/src/extension/context-help.ts';
        export { productLookupTarget } from './packages/language/src/rxnorm-product-search.ts';
        export { productCompletion } from './packages/language/src/rxnorm-product-completion.ts';
    `, resolveDir: root }, alias: { 'clinical-dsl-language': root + 'packages/language/src/index.ts' },
    platform: 'node', format: 'cjs', bundle: true, write: false, external: ['vscode']
})).outputFiles[0].text;

const product = { name: 'DemoBrand', display: 'Example verified tablet', release: '2026-10-05', din: '00012345',
    rxcui: '900001', ingredientNames: ['demomed'], presentation: { routes: ['ORAL'], strength: '20 mg' } };
const defaults = { DemoBrand: { ...product, substances: product.ingredientNames } };
const pair = { dose: '40 mg', frequency: '4-6H PRN', page: 5, context: 'Fixture only', evidence: 'Fixture passage' };
const flush = () => new Promise(resolve => setImmediate(resolve));

function setup(t, input, { info, postInfo, lookup, settings = {}, later, postWait, selectedProduct = product } = {}) {
    const uri = 'file:///workspace/preview.clinical';
    const subscriptions = [], hints = [], hovers = [], requests = [], fetches = [];
    let doc = TextDocument.create(uri, 'clinical-dsl', 1, input);
    const callbacks = {};
    const listen = key => cb => { callbacks[key] = cb; return { dispose: () => delete callbacks[key] }; };
    class Position {
        constructor(line, character) { this.line = line; this.character = character; }
        isEqual(p) { return this.line === p.line && this.character === p.character; }
    }
    const at = offset => { const p = doc.positionAt(offset); return new Position(p.line, p.character); };
    const document = { languageId: 'clinical-dsl', uri: { toString: () => uri }, get version() { return doc.version; },
        offsetAt: p => doc.offsetAt(p), getText: () => doc.getText(), lineAt(i) {
            const text = doc.getText().split(/\r?\n/)[i];
            return { text, range: { end: new Position(i, text.length) } };
        } };
    const selection = { active: at(input.length), isEmpty: true };
    const editor = { document, selection, selections: [selection], setDecorations(_type, decoration) {
        hints.push(decoration[0]?.renderOptions.after.contentText);
        hovers.push(decoration[0]?.hoverMessage?.value);
    }, edit() { assert.fail('typing must never edit the document'); } };
    const vscode = { Position, Range: class { constructor(start, end) { this.start = start; this.end = end; } }, ThemeColor: class {},
        MarkdownString: class { appendText(value) { this.value = value; return this; } },
        window: { activeTextEditor: editor, createTextEditorDecorationType: () => ({ dispose() {} }),
            onDidChangeActiveTextEditor: listen('active'), onDidChangeTextEditorSelection: listen('cursor') },
        workspace: { isTrusted: true, onDidChangeTextDocument: listen('edit'), onDidChangeConfiguration: listen('config'),
            getConfiguration: () => ({ get: (key, fallback) => settings[key] ?? (key === 'defaultProducts' ? defaults : fallback) }) } };
    let tick, timer;
    const queue = (cb, ms, ...args) => {
        if (ms !== 200) return setTimeout(cb, ms, ...args);
        tick = cb; timer = {}; return timer;
    };
    const cancel = id => { if (timer && id === timer) { tick = undefined; timer = undefined; } else clearTimeout(id); };
    const fetcher = async (url, options) => {
        fetches.push({ url, options });
        const sha = 'a'.repeat(64);
        const body = (options.method === 'POST' ? postInfo : info) ?? { status: 'available', sha256: sha, regimenSuggestions: [pair],
            pdfPath: '/monograph.pdf?' + url.searchParams + '&sha256=' + sha + '&token=' + 'b'.repeat(64) };
        if (options.method === 'POST' && postWait) await postWait;
        if (later) await later;
        return { ok: true, json: async () => body };
    };
    const module = { exports: {} };
    vm.runInNewContext(bundle, { module, exports: module.exports, process, console, URL, URLSearchParams,
        AbortSignal, AbortController, TextEncoder, TextDecoder, setTimeout: queue, clearTimeout: cancel, fetch: fetcher,
        require: id => id === 'vscode' ? vscode : require(id) });
    const api = module.exports;
    const dismiss = api.registerSubstancePreview({ subscriptions }, async params => {
        requests.push(params);
        const offset = doc.offsetAt(params.position);
        const target = api.productTargetAt(doc.getText(), offset);
        assert.ok(target);
        const prefix = doc.getText().slice(target.start, offset);
        const intent = api.productLookupTarget(prefix, settings.defaultProducts ?? defaults);
        const item = selectedProduct && api.productCompletion({ textDocument: doc, parseResult: api.parseClinicalDocumentResult(doc.getText()) },
            target, { ...selectedProduct, lookupQuery: intent.query }, prefix);
        return lookup ? lookup(item, params) : item;
    });
    t.after(() => subscriptions.forEach(s => s.dispose()));
    return { fetches, hints, hovers, requests, settings, document, dismiss, editor, callbacks,
        async type(text) {
            doc = TextDocument.create(uri, 'clinical-dsl', doc.version + 1, text);
            selection.active = at(text.length);
            callbacks.edit({ document });
            callbacks.cursor({ textEditor: editor });
        },
        async elapsed() { const run = tick; tick = undefined; run?.(); await flush(); },
        cursor(offset) { selection.active = at(offset); callbacks.cursor({ textEditor: editor }); } };
}

test('brand or substance prefix previews the exact generated line with distinct medication dose and strength, without applying it', async t => {
    for (const text of ['De', 'dem', 'Medication old: demo']) {
        const h = setup(t, text);
        assert.equal(h.requests.length, 0);
        await h.elapsed();
        assert.equal(h.requests.length, 1);
        assert.equal(h.fetches.length, 1);
        assert.equal(h.fetches[0].url.pathname, '/monograph-preview');
        assert.equal(h.fetches[0].options.method, 'GET');
        assert.equal(h.fetches[0].url.search, '?release=2026-10-05&rxcui=900001&din=00012345');
        assert.equal(h.hints.at(-1), '→ Medication demomed: dose 40 mg route PO frequency 4-6H PRN strength 20 mg  [Tab]');
        assert.equal(h.hovers.at(-1), 'Fixture only · Health Canada monograph, PDF p. 5.');
        assert.equal(h.document.getText(), text);
        await h.type(text + 'm');
        assert.equal(h.hints.at(-1), undefined);
        assert.equal(h.hovers.at(-1), undefined);
    }
});

test('missing or unverifiable source shows only supported catalog fields and an ellipsis', async t => {
    for (const info of [{ status: 'unavailable' },
        { status: 'available', regimenSuggestions: [pair, pair] },
        { status: 'available', regimenSuggestions: [pair], sha256: 'a'.repeat(64), pdfPath: '/monograph.pdf?din=00000000' }]) {
        const h = setup(t, 'demo', { info, postInfo: { status: 'unavailable' } });
        await h.elapsed();
        assert.equal(h.hints.at(-1), '→ Medication demomed: route PO strength 20 mg …  [Tab]');
        assert.equal(h.hovers.at(-1), undefined);
    }
});

test('one-letter prefixes, comments, no editor suggestions and mismatched identities never produce a preview', async t => {
    for (const [input, options] of [['d', {}], ['// dem', {}], ['Medication d:', {}],
        ['de', { settings: { 'inlineSuggest.enabled': false } }],
        ['de', { lookup(item) { item.command.arguments[0].din = '00000000'; return item; } }]]) {
        const h = setup(t, input, options);
        await h.elapsed();
        assert.equal(h.fetches.length, 0);
        assert.equal(h.hints.length, 0);
    }
});

test('typing, dismissing on Tab, moving the cursor or changing configuration invalidates delayed results', async t => {
    for (const alter of [h => h.type('d'), h => h.dismiss(), h => h.cursor(0),
        h => { h.settings.searchEnabled = false; h.callbacks.config({ affectsConfiguration: () => true }); }]) {
        let release;
        const later = new Promise(resolve => { release = resolve; });
        const h = setup(t, 'de', { later });
        await h.elapsed();
        assert.ok(h.hints.at(-1)?.includes('Medication demomed:'));
        await alter(h);
        release();
        await flush();
        assert.equal(h.hints.at(-1), undefined);
        assert.ok(h.fetches[0].options.signal.aborted);
    }
});

test('rapid edits debounce, reuse the verified result and preserve existing inline fields during preview', async t => {
    const h = setup(t, 'd');
    await h.type('de');
    await h.type('dem');
    await h.elapsed();
    assert.equal(h.requests.length, 1);
    assert.equal(h.fetches.length, 1);
    await h.type('demob');
    await h.elapsed();
    assert.equal(h.requests.length, 2);
    assert.equal(h.fetches.length, 1);
    const text = 'Medication morning: demo dose 40 mg';
    await h.type(text);
    h.cursor(text.indexOf(' dose'));
    await h.elapsed();
    assert.equal(h.hints.at(-1), '→ Medication demomed: dose 40 mg route PO frequency 4-6H PRN strength 20 mg  [Tab]');
    assert.equal(h.document.getText(), text);
});

test('an already accepted exact name stays clear after the cursor returns to it', async t => {
    const text = '// @rxnorm demomed 900001 2026-10-05 00012345 "Example verified tablet"\nMedication demomed: dose 40 mg route PO frequency 4-6H PRN strength 20 mg\n';
    const h = setup(t, text);
    h.cursor(text.indexOf(': dose'));
    await h.elapsed();
    assert.equal(h.fetches.length, 0);
    assert.equal(h.hints.length, 0);
});

test('an exact workspace override downloads its first-use PDF once across continued typing', async t => {
    for (const [prefix, next, name] of [['ibu', 'ibup', 'ibuprofen'], ['tyl', 'tyle', 'acetaminophen']]) {
        let finish;
        const postWait = new Promise(resolve => { finish = resolve; });
        const h = setup(t, prefix, { settings: { defaultProducts: { [next]: { rxcui: product.rxcui, din: product.din } } }, selectedProduct: { ...product, ingredientNames: [name] },
            info: { status: 'unavailable' }, postWait });
        await h.elapsed();
        assert.deepEqual(h.fetches.map(x => [x.options.method, x.url.pathname]), [['GET', '/monograph-preview'], ['POST', '/monograph']]);
        assert.equal(h.document.getText(), prefix);
        await h.type(next);
        await h.elapsed();
        finish();
        await flush();
        assert.equal(h.fetches.length, 2, 'same DIN, one download across subsequent letters');
        assert.equal(h.hints.at(-1), `→ Medication ${name}: dose 40 mg route PO frequency 4-6H PRN strength 20 mg  [Tab]`);
        assert.equal(h.document.getText(), next);
    }
});

test('unknown or ambiguous automatic catalog results never start monograph lookups', async t => {
    for (const overrides of [{ selectedProduct: null }, { lookup(item) { item.data.lookupQuery = 'unrelated'; return item; } }]) {
        const h = setup(t, 'ibu', { settings: { defaultProducts: {} }, ...overrides });
        await h.elapsed();
        assert.equal(h.fetches.length, 0);
        assert.equal(h.hints.length, 0);
    }
});

test('a cold catalog preview confirms the same RxCUI and reads only the final DIN with a verified regimen before Tab', async t => {
    const finalDin = '00012346';
    for (const [input, ingredient] of [['ibu', 'ibuprofen'], ['tyl', 'acetaminophen'], ['tyle', 'acetaminophen']]) {
        const h = setup(t, input, { settings: { defaultProducts: {} }, selectedProduct: { ...product, ingredientNames: [ingredient] },
            lookup(item, params) {
                item.data.lookupMode = 'catalog';
                item.data.regimenVerified = params.commit;
                item.data.selectionReason = 'Fixture presentation choice';
                if (params.commit) {
                    assert.equal(params.expectedRxcui, product.rxcui);
                    const bound = item.command.arguments[0];
                    item.textEdit.newText = item.textEdit.newText.replace(bound.din, finalDin);
                    bound.din = finalDin;
                }
                return item;
            } });
        await h.elapsed();
        assert.deepEqual(h.requests.map(r => r.commit), [false, true]);
        assert.deepEqual(h.fetches.map(({ options, url }) => [options.method, url.pathname, url.searchParams.get('din')]),
            [['GET', '/monograph-preview', finalDin]]);
        assert.equal(h.hints.at(-1), `→ Medication ${ingredient}: dose 40 mg route PO frequency 4-6H PRN strength 20 mg  [Tab]`);
        assert.ok(h.hovers.at(-1).includes('Fixture presentation choice'));
        assert.equal(h.document.getText(), input);
    }
});

test('a typed strength selects the matching product while the PDF independently supplies the dose', async t => {
    const h = setup(t, 'dem 0.02 g');
    await h.elapsed();
    assert.equal(h.hints.at(-1), '→ Medication demomed: dose 40 mg route PO frequency 4-6H PRN strength 20 mg  [Tab]');
    assert.equal(h.document.getText(), 'dem 0.02 g');
    const wrong = setup(t, 'dem 25mg');
    await wrong.elapsed();
    assert.equal(wrong.hints.length, 0);
    assert.equal(wrong.fetches.length, 0);
});
