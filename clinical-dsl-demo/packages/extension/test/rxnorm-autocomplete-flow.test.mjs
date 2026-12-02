import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { createServer } from 'node:http';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { build } from 'esbuild';
import { harness as monographEditor, items as presentations, bound } from './support/monograph.mjs';
import { createMessageConnection, IPCMessageReader, IPCMessageWriter } from 'vscode-languageserver/node';

// Synthetic catalog data: these identifiers are test fixtures, not RxNorm claims.
const release = '2026-10-05';
const product = { rxcui: '900001', display: 'aspirin 81 MG Oral Tablet [Synthetic "A"]', tty: 'SCD', release };
const din = '00012346';
const visibleBinding = { rxcui: product.rxcui, display: product.display, release };
const defaults = { aspirin: { rxcui: product.rxcui, din } };
function candidateResponse(p = product, ingredient = 'aspirin') {
    return { release, rxcui: p.rxcui, rxnormDisplay: p.display, items: [
        { din: '00012345', drugCode: 1, brandName: 'Synthetic other DIN', ingredients: ['Fixture 81 MG'], forms: ['TABLET'], routes: ['ORAL'], strength: '81 mg' },
        { din, drugCode: 2, brandName: 'Synthetic matching DIN', ingredientNames: [ingredient], ingredients: ['Fixture 81 MG'], forms: ['TABLET'], routes: ['ORAL'], strength: '81 mg' }
    ] };
}
function medicationLine(text) {
    return text.split(/\r?\n/).find(line => /^\s*medication\b/i.test(line));
}
function assertCompact(text, alias, p = product) {
    assert.ok(text.includes(`// @rxnorm ${alias} ${p.rxcui} ${release} ${din} ${JSON.stringify(p.display)}`), 'Exact catalog identity must survive reload');
    const line = medicationLine(text);
    assert.match(line, /^\s*medication\s+\w+:/i);
    assert.doesNotMatch(line, /\b(product|rxcui|rxnormRelease)\b/i, 'Product details belong outside the Medication line');
}
const root = fileURLToPath(new URL('../../../', import.meta.url));
const temporary = await mkdtemp(path.join(os.tmpdir(), 'clinical-autocomplete-flow-'));
const serverFile = path.join(temporary, 'server.cjs');
await build({
    absWorkingDir: root,
    entryPoints: ['packages/extension/src/language/main.ts'],
    alias: { 'clinical-dsl-language': path.join(root, 'packages/language/src/index.ts') },
    outfile: serverFile, bundle: true, platform: 'node', format: 'cjs'
});
after(() => rm(temporary, { recursive: true, force: true }));

async function catalog(t, handler) {
    const requests = [];
    const server = createServer(async (request, response) => {
        const url = new URL(request.url, 'http://127.0.0.1');
        requests.push(url);
        const payload = handler ? await handler(url, response) : url.pathname === '/default-product'
            ? { release, query: url.searchParams.get('q'), status: 'not-found' }
            : candidateResponse();
        response.writeHead(response.statusCode, { 'content-type': 'application/json' });
        response.end(JSON.stringify(payload));
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve); }));
    return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

async function languageServer(t, url, configuration, defaultProducts = defaults, defaultProductOnTab = false) {
    const child = fork(serverFile, ['--node-ipc'], { silent: true, execArgv: [] });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    const connection = createMessageConnection(new IPCMessageReader(child), new IPCMessageWriter(child));
    const listeners = new Set();
    connection.onNotification('clinical-dsl/showPlansReady', message => {
        for (const listener of listeners) listener(message);
    });
    connection.onNotification('textDocument/publishDiagnostics', () => {});
    connection.onNotification('window/logMessage', () => {});
    connection.onRequest('client/registerCapability', () => null);
    if (configuration) connection.onRequest('workspace/configuration', params =>
        Promise.all(params.items.map(item => configuration(item))));
    connection.listen();
    t.after(() => { connection.dispose(); child.kill(); });
    await connection.sendRequest('initialize', {
        processId: process.pid, rootUri: null, workspaceFolders: [],
        capabilities: configuration ? { workspace: { configuration: true } } : {},
        initializationOptions: { defaultProductOnTab, rxnormSearch: { enabled: true, url, release, defaultProducts } }
    });
    await connection.sendNotification('initialized', {});
    async function update(uri, text, version = 1) {
        const ready = new Promise((resolve, reject) => {
            const listener = message => {
                if (message.uri === uri && message.version === version) {
                    clearTimeout(timer); listeners.delete(listener); resolve();
                }
            };
            const timer = setTimeout(() => {
                listeners.delete(listener);
                reject(new Error(`No validation for ${uri} version ${version}: ${output}`));
            }, 5000);
            listeners.add(listener);
        });
        await connection.sendNotification(version === 1 ? 'textDocument/didOpen' : 'textDocument/didChange', version === 1 ? {
            textDocument: { uri, languageId: 'clinical-dsl', version, text }
        } : { textDocument: { uri, version }, contentChanges: [{ text }] });
        await ready;
    }
    return {
        connection, update,
        complete: (uri, text, offset = text.length, triggerKind = 1) => connection.sendRequest('textDocument/completion', {
            textDocument: { uri }, position: positionAt(text, offset), context: { triggerKind }
        }),
        defaultAt: (uri, text, version, offset = text.length, options = {}) => connection.sendRequest('clinical-dsl/defaultProductAt', {
            textDocument: { uri }, position: positionAt(text, offset), version, ...options
        }),
        preview: (uri, version) => connection.sendRequest('clinical-dsl/getShowPlans', { uri, version })
    };
}

function positionAt(text, offset) {
    const before = text.slice(0, offset);
    return { line: before.split('\n').length - 1, character: offset - before.lastIndexOf('\n') - 1 };
}
function offsetAt(text, position) {
    const lines = text.split('\n');
    return lines.slice(0, position.line).reduce((sum, line) => sum + line.length + 1, 0) + position.character;
}
function applyCompletion(text, item) {
    assert.ok(item.textEdit, 'Completion must explicitly delimit the replacement');
    const edits = [item.textEdit, ...(item.additionalTextEdits ?? [])].map(edit => ({
        start: offsetAt(text, edit.range.start), end: offsetAt(text, edit.range.end), text: edit.newText
    })).sort((a, b) => b.start - a.start || b.end - a.end);
    let lastStart = text.length + 1;
    for (const edit of edits) {
        assert.ok(edit.end <= lastStart, 'Completion edits must not overlap');
        text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
        lastStart = edit.start;
    }
    return text;
}
function selected(result) {
    const matches = result?.items?.filter(item => item.command?.command === 'clinical-dsl.monograph.afterAcceptance') ?? [];
    assert.equal(matches.length, 1, 'Exactly one configured product is offered');
    const [item] = matches;
    assert.ok(item, `Expected synthetic product among ${JSON.stringify(result?.items?.map(item => item.label))}`);
    return item;
}

test('typing only a product prefix on a new line can create a medication', { timeout: 15000 }, async t => {
    const backend = await catalog(t);
    const server = await languageServer(t, backend.url);
    const uri = 'file:///rxnorm-flow/bare-new.clinical';
    const before = 'Patient Alice: age 45, condition Fever\n';
    const after = '\nPlan P: for Alice prescribe aspirin';
    await server.update(uri, before + 'a' + after);
    const initial = await server.complete(uri, before + 'a' + after, before.length + 1);
    assert.equal(initial?.isIncomplete, true);
    assert.equal(backend.requests.length, 0);
    const text = before + 'aS' + after;
    await server.update(uri, text, 2);
    const item = selected(await server.complete(uri, text, before.length + 2, 3));
    assert.equal(backend.requests[0].pathname, '/canadian-products');
    assert.equal(backend.requests[0].searchParams.get('rxcui'), product.rxcui);
    assert.deepEqual(item.command.arguments, [{ uri, alias: 'aspirin', rxcui: product.rxcui, display: product.display, release, din }]);
    const completed = applyCompletion(text, item);
    assertCompact(completed, 'aspirin');
    assert.equal(medicationLine(completed).trim(), 'Medication aspirin:');
    assert.ok(completed.startsWith(before) && completed.endsWith(after));
});

test('the configured DIN fills four editable fields without a picker and the plan survives reopening', { timeout: 15000 }, async t => {
    // The fictional catalog and PDF response exercise the exact four-field rendering.
    const display = 'aspirin 500 MG Oral Tablet';
    const editor = await monographEditor(t, {
        candidates: { release, rxcui: bound.rxcui, rxnormDisplay: display, items: presentations.map(p => ({
            ...p, strength: '500 mg', ingredients: ['ACETYLSALICYLIC ACID 500 MG'], ingredientNames: ['aspirin']
        })) },
        info: { regimenSuggestions: [{ dose: '500 mg', frequency: 'q4-6h PRN', page: 16,
            context: 'Synthetic adult dosage section', evidence: 'Fixture regimen for the selected strength.' }] },
        noticeAction: () => undefined
    });
    const lsp = await languageServer(t, editor.origin, undefined, { aspirin: { rxcui: '900001', din } }, true);
    const draft = 'Patient Alice: age 45, condition Fever\nMedication Dimineata: aSp\nPlan P: prescribe Dimineata for Alice\nshow P';
    const cursor = draft.indexOf('aSp') + 3;
    await lsp.update(editor.uri, draft);
    const menu = await lsp.complete(editor.uri, draft, cursor);
    assert.ok(!menu?.items?.some(item => item.command?.command === 'clinical-dsl.monograph.afterAcceptance'));
    assert.equal(await lsp.defaultAt(editor.uri, draft, 0, cursor), null, 'Ignore a Tab request from an older editor version');
    const item = await lsp.defaultAt(editor.uri, draft, 1, cursor);
    assert.equal(item?.command?.command, 'clinical-dsl.monograph.afterAcceptance');
    const accepted = applyCompletion(draft, item);
    editor.edit(accepted);
    await editor.commands.get(item.command.command)(...item.command.arguments);
    assert.deepEqual(editor.picks, []);
    const confirmed = editor.requests.filter(entry => entry.path === '/monograph');
    assert.equal(confirmed.length, 1);
    assert.equal(confirmed[0].query.din, din);
    const filled = editor.document.getText();
    assertCompact(filled, 'aspirin', { rxcui: '900001', display });
    assert.equal(medicationLine(filled), 'Medication aspirin: dose 500 mg route PO frequency 4-6H PRN strength 500 mg');
    assert.match(filled, /Plan P: prescribe aspirin for Alice/);
    assert.doesNotMatch(filled, /Dimineata/);
    const changed = filled.replace('dose 500 mg', 'dose 10 mg').replace('frequency 4-6H PRN', 'frequency 6H PRN');
    await lsp.update(editor.uri, changed, 2);
    const parsed = JSON.parse((await lsp.preview(editor.uri, 2)).items[0].json).medication;
    assert.deepEqual(parsed.dose, { amount: 10, unit: 'mg' });
    assert.equal(parsed.frequency, 'Q6H PRN');
    assert.equal(parsed.productStrength, '500 mg');
    assert.equal(parsed.route, 'PO');
    assert.equal(parsed.productBinding.rxcui, '900001');
    await lsp.connection.sendNotification('textDocument/didClose', { textDocument: { uri: editor.uri } });
    await lsp.update(editor.uri, changed);
    assert.deepEqual(JSON.parse((await lsp.preview(editor.uri, 1)).items[0].json).medication, parsed);
});

for (const scenario of [
    { title: 'a new catalog entry completes without a workspace preference', input: 'sam', preferences: {} },
    { title: 'a product strength in the document overrides a workspace preference', input: 'sam 25mg',
        strength: '25 mg', preferences: { sampleine: { rxcui: '900007', din: '00012345' } } }
]) {
    test(scenario.title + ' through the language server and editor', { timeout: 15000 }, async t => {
        const name = 'sampleine';
        const display = 'sampleine 25 MG Oral Tablet [Example]';
        const item = { brandName: 'Example', display, rxcui: '900006', din, ingredientNames: [name], routes: ['ORAL'], strength: '25 mg' };
        const editor = await monographEditor(t, {
            discover: (query, method) => ({ release, query, status: 'selected', reason: 'Synthetic catalog match.',
                item: method === 'POST' ? item : { ...item, din: '00012345' }, regimenVerified: method === 'POST' }),
            candidates: { release, rxcui: item.rxcui, rxnormDisplay: display,
                items: [{ ...presentations[1], ingredientNames: [name], strength: '25 mg', ingredients: ['SAMPLEINE 25 MG'] }] },
            info: { regimenSuggestions: [{ dose: '50 mg', frequency: 'q8h', page: 3,
                context: 'Synthetic adult dosage section', evidence: 'Test instruction for two tablets.' }] },
            noticeAction: () => undefined
        });
        const { input, preferences } = scenario;
        const server = await languageServer(t, editor.origin, undefined, preferences, true);
        await server.update(editor.uri, input);
        const provisional = await server.defaultAt(editor.uri, input, 1, input.length, { commit: false });
        assert.equal(provisional?.command?.arguments[0].din, '00012345');
        const action = await server.defaultAt(editor.uri, input, 1, input.length, { commit: true, expectedRxcui: item.rxcui });
        assert.ok(action?.command);
        editor.edit(applyCompletion(input, action));
        await editor.commands.get(action.command.command)(...action.command.arguments);
        assert.equal(medicationLine(editor.document.getText()), 'Medication sampleine: dose 50 mg route PO frequency 8H strength 25 mg');
        assertCompact(editor.document.getText(), name, item);
        const query = scenario.strength ? { release, q: 'sam', strength: scenario.strength } : { release, q: 'sam' };
        const searches = editor.requests.filter(entry => entry.path === '/default-product');
        assert.deepEqual(searches.map(entry => [entry.method, entry.query]), [
            ['GET', query], ['POST', { ...query, rxcui: item.rxcui }]
        ]);
        assert.equal(editor.requests.find(entry => entry.path === '/monograph').query.din, din);
        assert.deepEqual(editor.picks, []);
    });
}

test('native preview and Tab propagate an unavailable catalog without turning it into a cached miss', { timeout: 10000 }, async t => {
    let oldService = true;
    const backend = await catalog(t, (url, response) => {
        if (oldService) {
            response.statusCode = 404;
            return { code: 'NOT_FOUND', message: 'Unknown endpoint.' };
        }
        return { release, query: url.searchParams.get('q'), status: 'not-found' };
    });
    const server = await languageServer(t, backend.url, undefined, {}, true);
    const uri = 'file:///rxnorm-flow/restart.clinical';
    const draft = 'example';
    await server.update(uri, draft);
    for (const commit of [false, true]) {
        await assert.rejects(server.defaultAt(uri, draft, 1, draft.length, { commit }), error =>
            error.data?.reason === 'catalogServiceFailure' && error.message.includes('matching Scala checkout'));
    }
    oldService = false;
    assert.equal(await server.defaultAt(uri, draft, 1, draft.length, { commit: true }), null);
    assert.equal(backend.requests.length, 3);
});

test('an unmatched prefix and ambiguous configured keys offer no arbitrary product', { timeout: 10000 }, async t => {
    const backend = await catalog(t);
    const server = await languageServer(t, backend.url, undefined, {
        alpha: { rxcui: '900001', din }, alpine: { rxcui: '900002', din: '00002345' }
    });
    const uri = 'file:///rxnorm-flow/ambiguous.clinical';
    for (const [i, prefix] of ['unknown', 'al'].entries()) {
        await server.update(uri, prefix, i + 1);
        const result = await server.complete(uri, prefix);
        assert.ok(!result?.items?.some(item => item.command?.command === 'clinical-dsl.monograph.afterAcceptance'));
    }
    assert.deepEqual(backend.requests.map(url => [url.pathname, url.searchParams.get('q')]), [['/default-product', 'unknown']]);
});

test('a bare prefix in a bound Medication updates the selected name and ID and retains its Plan', { timeout: 15000 }, async t => {
    const met = { ...product, display: 'Metformin fixture tablet', rxcui: '900003' };
    const backend = await catalog(t, () => candidateResponse(met, 'metformin'));
    const server = await languageServer(t, backend.url, undefined, { Metformin: { rxcui: met.rxcui, din } });
    const uri = 'file:///rxnorm-flow/bare-reselection.clinical';
    const text = 'Patient Alice: age 45, condition Fever\n' +
        'Medication MorningMedication: dose 10mg, mEtFormin, product "Old label" rxcui "900002" rxnormRelease /* keep */ "2025-01-01" route PO frequency BID\n' +
        'Plan P: prescribe MorningMedication for Alice\nshow P';
    await server.update(uri, text);
    const offset = text.indexOf('mEtF') + 4;
    const result = await server.complete(uri, text, offset);
    const item = selected(result);
    assert.equal(backend.requests[0].searchParams.get('rxcui'), met.rxcui);
    const changed = applyCompletion(text, item);
    assert.doesNotMatch(medicationLine(changed), /rxnormRelease|900002|Old label|MorningMedication/i);
    assert.ok(changed.includes('/* keep */'));
    assertCompact(changed, 'metformin', met);
    assert.match(changed, /Plan P: prescribe metformin for Alice/);
    await server.update(uri, changed, 2);
    const preview = await server.preview(uri, 2);
    assert.equal(preview.items[0].error, undefined);
    const medication = JSON.parse(preview.items[0].json).medication;
    assert.equal(medication.name, 'metformin');
    assert.deepEqual(medication.productBinding, { display: met.display, rxcui: met.rxcui, release });
    assert.deepEqual(medication.dose, { amount: 10, unit: 'mg' });
    assert.equal(medication.route, 'PO');
    assert.equal(medication.frequency, 'BID');
});

test('typing a prefix, accepting its edits and reopening preserves exact product identity', { timeout: 15000 }, async t => {
    const backend = await catalog(t);
    const server = await languageServer(t, backend.url);
    const uri = 'file:///rxnorm-flow/new.clinical';
    const draft = 'mEdIcAtIoN aSpI';
    await server.update(uri, draft);
    const completed = applyCompletion(draft, selected(await server.complete(uri, draft)));
    const alias = /^medication\s+(\w+)/i.exec(medicationLine(completed))[1];
    assertCompact(completed, alias);
    const text = `Patient Alice: age 45, condition Fever\n${completed.trimEnd()} dose 10mg route PO frequency BID\nPlan DemoPlan: for Alice prescribe ${alias}\nshow DemoPlan`;
    await server.update(uri, text, 2);
    const preview = await server.preview(uri, 2);
    assert.equal(preview.items[0].error, undefined);
    const medication = JSON.parse(preview.items[0].json).medication;
    assert.deepEqual(medication.productBinding, visibleBinding);
    assert.deepEqual(medication.dose, { amount: 10, unit: 'mg' });
    await server.connection.sendNotification('textDocument/didClose', { textDocument: { uri } });
    await server.update(uri, text);
    assert.deepEqual(JSON.parse((await server.preview(uri, 1)).items[0].json).medication, medication);
    assert.equal(backend.requests.length, 1);
    assert.equal(backend.requests[0].pathname, '/canadian-products');
    assert.equal(backend.requests[0].searchParams.get('rxcui'), product.rxcui);
    assert.equal(backend.requests[0].searchParams.get('release'), release);
    assert.deepEqual([...backend.requests[0].searchParams.keys()].sort(), ['release', 'rxcui'].sort());
});

test('applying a new product renames the declaration and its Plan reference while retaining administration fields', { timeout: 15000 }, async t => {
    const backend = await catalog(t);
    const server = await languageServer(t, backend.url);
    const uri = 'file:///rxnorm-flow/reselect.clinical';
    const text = `Patient Alice: age 45, condition Fever\nMedication aspiAlias: frequency BID rxcui "900002" route PO rxnormRelease /* keep this note */ "2025-01-01" dose 10mg\nPlan DemoPlan: for Alice prescribe aspiAlias\nshow DemoPlan`;
    await server.update(uri, text);
    const cursor = text.indexOf('aspiAlias') + 4;
    const changed = applyCompletion(text, selected(await server.complete(uri, text, cursor)));
    assert.match(changed, /Medication aspirin:/);
    assert.match(changed, /prescribe aspirin/);
    assertCompact(changed, 'aspirin');
    assert.doesNotMatch(changed, /\brxnormRelease\b|2025-01-01/i);
    assert.ok(changed.includes('/* keep this note */'));
    await server.update(uri, changed, 2);
    const preview = await server.preview(uri, 2);
    assert.equal(preview.items[0].error, undefined);
    const medication = JSON.parse(preview.items[0].json).medication;
    assert.equal(medication.name, 'aspirin');
    assert.deepEqual(medication.productBinding, visibleBinding);
    assert.deepEqual(medication.dose, { amount: 10, unit: 'mg' });
    assert.equal(medication.route, 'PO');
    assert.equal(medication.frequency, 'BID');
});

test('product search inside the RxCUI field works for an arbitrary existing alias', { timeout: 10000 }, async t => {
    const backend = await catalog(t);
    const server = await languageServer(t, backend.url);
    const uri = 'file:///rxnorm-flow/binding-field.clinical';
    const draft = 'Medication MorningMedication: rxcui "aspi"';
    await server.update(uri, draft);
    const item = selected(await server.complete(uri, draft, draft.indexOf('aspi') + 4));
    assertCompact(applyCompletion(draft, item), 'aspirin');
    const text = `Patient Alice: age 45, condition Fever\nMedication MorningMed: dose 10mg rxcui "aspi" product "Old catalog label" route PO frequency BID\nPlan DemoPlan: prescribe MorningMed for Alice\nshow DemoPlan`;
    await server.update(uri, text, 2);
    const changed = applyCompletion(text, selected(await server.complete(uri, text, text.indexOf('aspi') + 4)));
    assert.match(changed, /Medication aspirin:/);
    assert.match(changed, /prescribe aspirin/);
    assert.doesNotMatch(changed, /Old catalog label|\brxnormRelease\b/i);
    assertCompact(changed, 'aspirin');
    await server.update(uri, changed, 3);
    const preview = await server.preview(uri, 3);
    assert.equal(preview.items[0].error, undefined);
    const medication = JSON.parse(preview.items[0].json).medication;
    assert.equal(medication.name, 'aspirin');
    assert.deepEqual(medication.productBinding, visibleBinding);
    assert.deepEqual(medication.dose, { amount: 10, unit: 'mg' });
});

test('non-product or wrong-release search responses cannot insert a binding', { timeout: 15000 }, async t => {
    const backend = await catalog(t, () => ({ ...candidateResponse(), release: '2025-01-01' }));
    const server = await languageServer(t, backend.url);
    const uri = 'file:///rxnorm-flow/invalid.clinical';
    const text = 'medication aspi';
    await server.update(uri, text);
    const result = await server.complete(uri, text);
    assert.ok(!result?.items?.some(item => JSON.stringify(item).includes('900001')));
});

for (const otherDocument of [false, true]) {
    test(`slow search does not block validation after ${otherDocument ? 'another document opens' : 'the active document changes'}`, { timeout: 10000 }, async t => {
        let received;
        const requestReceived = new Promise(resolve => { received = resolve; });
        let releaseResponse;
        const responseAllowed = new Promise(resolve => { releaseResponse = resolve; });
        const backend = await catalog(t, async url => {
            received();
            await responseAllowed;
            return candidateResponse();
        });
        const server = await languageServer(t, backend.url);
        const uri = 'file:///rxnorm-flow/slow.clinical';
        const draft = 'medication aspi';
        await server.update(uri, draft);
        const pending = server.complete(uri, draft).catch(error => {
            assert.ok([-32800, -32801, -32802].includes(error.code), `Unexpected completion failure: ${error}`);
            return undefined;
        });
        await requestReceived;
        let timeout;
        try {
            const update = otherDocument
                ? server.update('file:///rxnorm-flow/other.clinical', 'Patient Alice: age 45, condition Fever')
                : server.update(uri, 'medication different', 2);
            await Promise.race([update, new Promise((_, reject) => {
                timeout = setTimeout(() => reject(new Error('Validation waited for the outstanding HTTP response')), 1000);
            })]);
            const result = await pending;
            assert.ok(!result?.items?.some(item => JSON.stringify(item).includes('900001')),
                'A cancelled lookup must not return a binding from stale document context');
        } finally {
            clearTimeout(timeout);
            releaseResponse();
        }
    });
}

test('a configured brand prefix can match a default whose official display starts with an ingredient', { timeout: 10000 }, async t => {
    const synonymProduct = { ...product, display: 'Acetyl synthetic synonym product' };
    const backend = await catalog(t, () => candidateResponse(synonymProduct));
    const server = await languageServer(t, backend.url);
    const uri = 'file:///rxnorm-flow/synonym.clinical';
    const text = 'medication aspi';
    await server.update(uri, text);
    const item = selected(await server.complete(uri, text));
    assert.match(item.filterText ?? item.label, /^aspi/i);
    assertCompact(applyCompletion(text, item), 'aspirin', synonymProduct);
});

test('autocomplete honors document-scoped RxNorm settings from the language client', { timeout: 10000 }, async t => {
    const backend = await catalog(t);
    const observedScopes = [];
    const server = await languageServer(t, backend.url, item => {
        if (item.section !== 'clinicalDsl.rxnorm') return {};
        observedScopes.push(item.scopeUri);
        return { searchEnabled: item.scopeUri.endsWith('enabled.clinical'), searchUrl: backend.url, release, defaultProducts: defaults };
    });
    const draft = 'medication aspi';
    const disabled = 'file:///rxnorm-flow/disabled.clinical';
    await server.update(disabled, draft);
    const disabledResult = await server.complete(disabled, draft);
    assert.ok(!disabledResult?.items?.some(item => JSON.stringify(item).includes('900001')));
    assert.equal(backend.requests.length, 0);
    const enabled = 'file:///rxnorm-flow/enabled.clinical';
    await server.update(enabled, draft);
    selected(await server.complete(enabled, draft));
    assert.deepEqual(observedScopes, [disabled, enabled]);
    assert.equal(backend.requests.length, 1);
});

test('an unresponsive client configuration request cannot block document parsing', { timeout: 10000 }, async t => {
    let requested;
    const received = new Promise(resolve => { requested = resolve; });
    let releaseSettings;
    const settings = new Promise(resolve => { releaseSettings = resolve; });
    const backend = await catalog(t);
    const server = await languageServer(t, backend.url, item => {
        if (item.section !== 'clinicalDsl.rxnorm') return {};
        requested();
        return settings;
    });
    const uri = 'file:///rxnorm-flow/config-wait.clinical';
    const draft = 'medication aspi';
    await server.update(uri, draft);
    const pending = server.complete(uri, draft).catch(error => {
        assert.ok([-32800, -32801, -32802].includes(error.code));
        return undefined;
    });
    await received;
    let timeout;
    try {
        await Promise.race([
            server.update(uri, 'medication another', 2),
            new Promise((_, reject) => {
                timeout = setTimeout(() => reject(new Error('Configuration RPC blocked document validation')), 600);
            })
        ]);
        const result = await pending;
        assert.ok(!result?.items?.some(item => JSON.stringify(item).includes('900001')));
        assert.equal(backend.requests.length, 0);
    } finally {
        clearTimeout(timeout);
        releaseSettings({ searchEnabled: true, searchUrl: backend.url, release, defaultProducts: defaults });
    }
});

test('bridge export retains a selected product after editor completion', { timeout: 15000,
    skip: !process.env.SCALA_BRIDGE_ROOT && 'Set SCALA_BRIDGE_ROOT to the companion Scala repository to check the bridge'
}, async t => {
    const backend = await catalog(t);
    const server = await languageServer(t, backend.url);
    const draft = 'aspi';
    const uri = 'file:///rxnorm-flow/export.clinical';
    await server.update(uri, draft);
    const completed = applyCompletion(draft, selected(await server.complete(uri, draft)));
    const alias = /^medication\s+(\w+)/i.exec(medicationLine(completed))[1];
    const input = path.join(temporary, 'completed.clinical');
    const text = `Patient Alice: age 45, condition Fever\n${completed.trimEnd()} dose 10mg route PO frequency BID\nPlan DemoPlan: for Alice prescribe ${alias}\nshow DemoPlan`;
    await writeFile(input, text);
    const { exportDocument } = await import(pathToFileURL(path.join(process.env.SCALA_BRIDGE_ROOT, 'bridge/export-ast.mjs')).href);
    const request = await exportDocument({ langiumRoot: root, input, release });
    assert.equal(request.schemaVersion, '2');
    assert.equal(request.policyVersion, 'explicit-product-v1');
    assert.deepEqual(request.mentions[0].productBinding, { ...visibleBinding, release });
    assert.equal(request.mentions[0].originalText, alias);
    const source = request.mentions[0].source;
    assert.equal(text.slice(source.start.offset, source.end.offset), source.text);
});
