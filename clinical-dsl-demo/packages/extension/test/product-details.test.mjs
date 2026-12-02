import assert from 'node:assert/strict';
import test from 'node:test';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import vm from 'node:vm';
import { build } from 'esbuild';
import { harness, bound } from './support/monograph.mjs';

const require = createRequire(import.meta.url);
const bundle = (await build({
    entryPoints: [fileURLToPath(new URL('../src/extension/product-details.ts', import.meta.url))],
    alias: { 'clinical-dsl-language': fileURLToPath(new URL('../../language/src/index.ts', import.meta.url)) },
    platform: 'node', format: 'cjs', bundle: true, write: false, external: ['vscode']
})).outputFiles[0].text;

function editor(text, memory = new Map()) {
    const commands = new Map();
    const modals = [];
    let provider;
    const disposable = { dispose() {} };
    const doc = {
        getText: () => text, languageId: 'clinical-dsl', version: 7, lineCount: text.split('\n').length,
        uri: { toString: () => 'file:///patient.clinical' }
    };
    const vscode = {
        Range: class { constructor(line, column) { this.start = { line, character: column }; } },
        CodeLens: class { constructor(range, command) { this.range = range; this.command = command; } },
        commands: { registerCommand(id, handler) { commands.set(id, handler); return disposable; } },
        languages: { registerCodeLensProvider(_language, p) { provider = p; return disposable; } },
        window: { activeTextEditor: { document: doc }, showInformationMessage(...args) { modals.push(args); } }
    };
    const module = { exports: {} };
    vm.runInNewContext(bundle, { module, exports: module.exports, require: id => id === 'vscode' ? vscode : require(id),
        process, console, setTimeout, clearTimeout, URL, TextEncoder, TextDecoder });
    module.exports.registerProductDetails({ subscriptions: [], workspaceState: memory });
    return { doc, modals,
        lenses: () => provider.provideCodeLenses(doc, { isCancellationRequested: false }),
        click: lens => commands.get(lens.command.command)(...lens.command.arguments) };
}

const sha = 'a'.repeat(64);
const name = 'Example 20 MG Oral Tablet';
const header = `// @rxnorm Morning 900001 2026-10-05 00000001 "${name}"`;
const pin = `// @monograph Morning 900001 2026-10-05 00000001 ${sha}`;
const line = 'Medication Morning: dose 20 mg route PO frequency 6H PRN strength 20 mg';

test('the button appears below the compact declaration with the exact product in its hover and click', async () => {
    const h = editor([header, pin, line, ''].join('\r\n'));
    const [lens] = h.lenses();
    assert.equal(lens.range.start.line, 3);
    assert.equal(lens.command.title, 'Product Details');
    for (const text of [name, '900001', '00000001', '2026-10-05', sha, '20 mg', '6H PRN', 'PO']) {
        assert.ok(lens.command.tooltip.includes(text), text);
    }
    await h.click(lens);
    assert.equal(h.modals[0][1].detail, lens.command.tooltip);
    h.doc.version++;
    await h.click(lens);
    assert.equal(h.modals.length, 1, 'an outdated button cannot show details from a previous edit');
});

test('only bound medications receive details and each click uses the corresponding declaration', async () => {
    const h = editor(['Medication Unbound: dose 5mg', header, line,
        'Medication Second: product "Other product" rxcui "900002"', 'Plan P:'].join('\n'));
    const [first, second, ...other] = h.lenses();
    assert.equal(other.length, 0);
    assert.equal(first.range.start.line, 3);
    assert.equal(second.range.start.line, 4);
    await h.click(second);
    assert.match(h.modals[0][1].detail, /Other product\nRxCUI: 900002/);
    assert.doesNotMatch(h.modals[0][1].detail, /900001/);
});

test('a duplicated or malformed reference cannot display a stale product', () => {
    assert.equal(editor([header, header, line].join('\n')).lenses().length, 0);
    assert.equal(editor([header.replace('900001', 'bad'), line].join('\n')).lenses().length, 0);
});

test('a reopened default shows its real source page and context offline only for the verified DIN and PDF', async t => {
    const instruction = { dose: '20 mg', frequency: 'Q6H PRN', page: 57,
        context: 'Adults · pain and fever (synthetic passage)', evidence: 'Synthetic tablet instruction.' };
    const info = { regimenSuggestions: [instruction] };
    const h = await harness(t, { info });
    const source = `// @rxnorm Morning ${bound.rxcui} ${bound.release} 00012345 "${bound.display}"\nMedication Morning:`;
    h.edit(source);
    await h.accept({ din: '00012345' });
    const saved = h.document.getText();
    const reopened = editor(saved, h.memory);
    const [lens] = reopened.lenses();
    assert.ok(lens.command.tooltip.includes('Monograph regimen context (PDF p. 57): ' + instruction.context));
    await reopened.click(lens);
    assert.equal(reopened.modals[0][1].detail, lens.command.tooltip);

    for (const changed of [saved.replaceAll('00012345', '00012346'),
        saved.replace('b'.repeat(64), 'c'.repeat(64)), saved.replaceAll(bound.rxcui, '900002'),
        saved.replaceAll(bound.release, '2026-11-02')]) {
        assert.doesNotMatch(editor(changed, h.memory).lenses()[0].command.tooltip, /pain and fever/);
    }
    const forged = saved.replace('Medication Morning:', '// Adults · pain and fever (forged)\nMedication Morning:');
    assert.doesNotMatch(editor(forged).lenses()[0].command.tooltip, /pain and fever/);

    for (const bad of [[], [instruction, instruction], [{ ...instruction, context: 'Adults\nFake label' }],
        [{ ...instruction, context: 'Adult'.repeat(500) }], [{ ...instruction, page: -1 }]]) {
        info.regimenSuggestions = bad;
        await h.reopen();
        assert.doesNotMatch(editor(h.document.getText(), h.memory).lenses()[0].command.tooltip, /pain and fever/);
    }
});
