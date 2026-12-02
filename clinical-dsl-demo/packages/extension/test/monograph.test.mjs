import { test } from 'node:test';
import assert from 'node:assert/strict';
import { bound, harness, items, release } from './support/monograph.mjs';

test('accepting confirms the exact DIN; reopening verifies the binding and uses only the local PDF endpoint', async t => {
    const h = await harness(t);
    await h.accept();
    assert.deepEqual(h.requests, [
        { path: '/canadian-products', method: 'GET', query: { release, rxcui: bound.rxcui } },
        { path: '/monograph', method: 'POST', query: { release, rxcui: bound.rxcui, din: '00012346' } }
    ]);
    assert.match(h.notices.at(-1), /DIN 00012346, revised 2025-03-04/);
    assert.equal(h.opened[0].origin, h.origin);
    assert.equal(h.opened[0].pathname, '/monograph.pdf');
    assert.equal(h.opened[0].searchParams.get('din'), '00012346');
    assert.equal(h.opened[0].hash, '#page=14');
    assert.equal(h.memory.size, 1);
    await h.accept();
    assert.equal(h.picks.length, 1, 'same workspace, declaration and product reuse the confirmed DIN');
    await h.reopen();
    assert.equal(h.picks.length, 2, 'reopen offers to change the previous choice when several DINs match');
    assert.match(h.picks.at(-1).at(-1).description, /previously selected/);
});

test('cancelling the presentation picker starts no download and saves no binding', async t => {
    const h = await harness(t, { cancel: true });
    await h.accept();
    assert.equal(h.requests.length, 1);
    assert.equal(h.opened.length, 0);
    assert.equal(h.memory.size, 0);
});

test('stale source identities before and during a pick never retrieve a PDF', async t => {
    const h = await harness(t, { duringPick: ({ edit, document }) => edit(document.getText().replace(bound.rxcui, '900007')) });
    await h.accept();
    assert.deepEqual(h.requests.map(r => r.path), ['/canadian-products']);
    await h.accept();
    assert.equal(h.requests.length, 1);
    assert.equal(h.opened.length, 0);
});

test('edits outside the product binding preserve the lookup and absent headings open the first page', async t => {
    const h = await harness(t, { info: { status: 'available', dosagePage: undefined },
        duringPick: ({ edit, document }) => edit(document.getText().replace('dose 5mg', 'dose 10mg')) });
    await h.accept();
    assert.equal(h.opened[0].origin, h.origin);
    assert.equal(h.opened[0].hash, '');
    assert.match(h.document.getText(), /dose 10mg/);
});

test('the browser opens only a signed URL for the selected DIN and expected PDF digest', async t => {
    for (const url of ['https://other.example/foreign.pdf',
        '/monograph.pdf?release=2026-10-05&rxcui=900001&din=00012345&sha256=' + 'b'.repeat(64) + '&token=' + 'a'.repeat(64)]) {
        const h = await harness(t, { info: { pdfPath: url } });
        await h.reopen();
        assert.equal(h.opened.length, 0);
        assert.match(h.warnings.at(-1), /Invalid cached PDF link/);
    }
});

test('a mismatch in the local RxNorm release or an unavailable official PDF is reported', async t => {
    const mismatch = await harness(t, { candidates: { rxcui: bound.rxcui, rxnormDisplay: 'Different product', release, items } });
    await mismatch.reopen();
    assert.match(mismatch.warnings.at(-1), /Select the product again/);
    assert.equal(mismatch.requests.length, 1);
    const unavailable = await harness(t, { info: { status: 'unavailable' } });
    await unavailable.accept();
    assert.match(unavailable.notices.at(-1), /no electronic monograph/);
    assert.equal(unavailable.opened.length, 0);
});

test('reopening uses the service label for an earlier release-pinned binding and rejects an unpinned id alone', async t => {
    const h = await harness(t);
    h.edit(`Medication Morning: rxcui "${bound.rxcui}" rxnormRelease "${release}"`);
    await h.reopen();
    assert.equal(h.opened.length, 1);
    h.edit(`Medication Morning: rxcui "${bound.rxcui}"`);
    await h.reopen();
    assert.equal(h.requests.length, 2);
    assert.match(h.notices.at(-1), /Place the cursor/);
});

const marker = `// @monograph Morning ${bound.rxcui} ${release} 00012346 ${'b'.repeat(64)}\n`;
const suggestion = { dose: '20 mg', frequency: 'Q4-6H PRN', page: 16,
    context: 'Example tablets; adult population; maximum stated in the source.',
    evidence: 'Synthetic PDF fixture: 20 mg every 4 to 6 hours as required.' };
const selected = `Medication Morning: product "${bound.display}" rxcui "${bound.rxcui}"`;

test('a selected presentation fills editable fields immediately and offers the exact source page', async t => {
    const h = await harness(t, { info: { regimenSuggestions: [suggestion] },
        noticeAction: (_message, buttons) => buttons.includes('Read source passage') ? 'Read source passage' : buttons[0] });
    h.edit(selected + ' route PO');
    await h.accept();
    assert.equal(h.document.getText(), marker + selected + ' route PO dose 20 mg frequency 4-6H PRN');
    assert.equal(h.editBatches.length, 1);
    assert.equal(h.picks.length, 1, 'the DIN picker is the only selection');
    assert.match(h.notices[0], /PDF p\. 16/);
    assert.ok(h.details[0].includes(suggestion.evidence));
    assert.ok(h.details[0].includes(suggestion.context));
    assert.equal(h.opened[0].hash, '#page=16');
    h.edit(h.document.getText().replace('dose 20 mg', 'dose 10 mg').replace('4-6H PRN', 'BID'));
    await h.reopen();
    assert.match(h.document.getText(), /dose 10 mg frequency BID$/);
    assert.equal(h.editBatches.length, 1, 'manual changes survive a second lookup');
    await h.accept();
    assert.match(h.notices.at(-1), /existing dose and frequency were kept/);
});

test('refusing optional source preview still leaves both fields in the document', async t => {
    const h = await harness(t, { info: { regimenSuggestions: [suggestion] }, noticeAction: () => undefined });
    h.edit(selected);
    await h.accept();
    assert.equal(h.document.getText(), marker + selected + ' dose 20 mg frequency 4-6H PRN');
    assert.equal(h.opened.length, 0);
});

test('auto-fill completes only a compatible partially written order', async t => {
    const h = await harness(t, { info: { regimenSuggestions: [{ ...suggestion, dose: '10 mg', frequency: 'Q8H' }] } });
    h.edit(selected + ' dose 10mg');
    await h.accept();
    assert.equal(h.document.getText(), marker + selected + ' dose 10mg frequency 8H');
    h.edit(selected + ' dose 3mg');
    await h.reopen();
    assert.equal(h.document.getText(), marker + selected + ' dose 3mg');
    h.edit(selected + ' route IV');
    await h.accept();
    assert.equal(h.document.getText(), marker + selected + ' route IV');
});

test('manual edits during lookup, missing evidence and a rejected editor transaction produce no dose draft', async t => {
    for (const overrides of [
        { duringPost: ({ edit, document }) => edit(document.getText() + ' route PO') },
        { info: { regimenSuggestions: [{ ...suggestion, evidence: '' }] } },
        { info: { regimenSuggestions: [] } },
        { info: { regimenSuggestions: [suggestion, { ...suggestion, context: 'A second qualifying population.' }] } },
        { info: { regimenSuggestions: [suggestion, { malformed: true }] } },
        { rejectEdit: true }
    ]) {
        const h = await harness(t, { info: { regimenSuggestions: [suggestion] }, ...overrides });
        h.edit(selected);
        await h.accept();
        assert.equal(h.editBatches.length, overrides.rejectEdit ? 0 : 1);
        if (h.editBatches.length) assert.ok(h.document.getText().startsWith(marker));
        assert.doesNotMatch(h.document.getText(), / dose | frequency /);
        assert.ok(h.opened[0]);
    }
});

test('a saved source supplies the exact DIN in another workspace for an entirely manual order', async t => {
    const h = await harness(t);
    const text = marker.replace('00012346', '00012345') + selected + ' dose 7 mg frequency 6H';
    h.edit(text);
    await h.accept();
    assert.equal(h.picks.length, 0);
    assert.equal(h.requests.at(-1).query.din, '00012345');
    assert.equal(h.document.getText(), text);
    assert.equal(h.editBatches.length, 0);
});

test('a new PDF revision replaces the reference only after explicit acceptance and retains manual doses', async t => {
    const older = marker.replace('b'.repeat(64), 'c'.repeat(64));
    const fields = selected + ' dose 7 mg frequency 6H';
    for (const update of [false, true]) {
        const h = await harness(t, { noticeAction: (_message, options) => update && options.includes('Use revised monograph') ? 'Use revised monograph' : undefined });
        h.edit(older + fields);
        await h.accept();
        assert.equal(h.document.getText(), (update ? marker : older) + fields);
        assert.equal(h.editBatches.length, update ? 1 : 0);
    }
});

test('a concurrent source change during download cannot overwrite a different confirmed DIN', async t => {
    const other = marker.replace('00012346', '00012345');
    const h = await harness(t, { duringPost: ({ edit }) => edit(other + selected) });
    h.edit(selected);
    await h.accept();
    assert.equal(h.document.getText(), other + selected);
    assert.equal(h.editBatches.length, 0);
});

const compact = `// @rxnorm Morning ${bound.rxcui} ${release} 00012345 "${bound.display}"\nMedication Morning:`;
const compactFields = ' dose 20 mg route PO frequency 4-6H PRN strength 20 mg';

test('configured RxNorm and DIN fill four compact fields in one transaction without a picker', async t => {
    const h = await harness(t, { info: { regimenSuggestions: [suggestion] } });
    h.edit(compact);
    await h.accept({ din: '00012345' });
    assert.equal(h.picks.length, 0);
    assert.equal(h.requests.at(-1).query.din, '00012345');
    assert.equal(h.editBatches.length, 1);
    assert.equal(h.document.getText().split('\n').at(-1), 'Medication Morning:' + compactFields);
    assert.match(h.document.getText(), /@monograph Morning 900001 2026-10-05 00012345 /);
    assert.equal(h.notices.length, 0);
    assert.equal(h.opened.length, 0);
    h.edit(h.document.getText().replace('dose 20 mg', 'dose 18 mg').replace('4-6H PRN', '6H PRN'));
    const edited = h.document.getText();
    await h.reopen();
    assert.equal(h.picks.length, 0);
    assert.equal(h.document.getText(), edited);
});

test('ineligible compact DIN and changed identity during lookup cannot pick a different product', async t => {
    const wrongDin = await harness(t);
    wrongDin.edit(compact.replace('00012345', '00012347'));
    await wrongDin.accept({ din: '00012347' });
    assert.deepEqual(wrongDin.requests.map(request => request.path), ['/canadian-products']);
    assert.equal(wrongDin.picks.length, 0);
    assert.match(wrongDin.warnings.at(-1), /default DIN 00012347/);
    const changed = await harness(t, { info: { regimenSuggestions: [suggestion] },
        duringPost: ({ edit }) => edit(compact.replace('00012345', '00012346')) });
    changed.edit(compact);
    await changed.accept({ din: '00012345' });
    assert.equal(changed.editBatches.length, 0);
});

test('an unavailable PDF leaves only supported Canadian catalog fields on a compact order', async t => {
    for (const info of [{ status: 'unavailable' }, { regimenSuggestions: [] }]) {
        const h = await harness(t, { info });
        h.edit(compact);
        await h.accept({ din: '00012345' });
        assert.equal(h.document.getText().split('\n').at(-1), 'Medication Morning: route PO strength 20 mg');
        assert.equal(h.picks.length, 0);
        assert.equal(h.opened.length, 0);
    }
});

test('compact defaults keep catalog strength distinct from the administered dose', async t => {
    const candidates = { release, rxcui: bound.rxcui, rxnormDisplay: bound.display, items };
    const h = await harness(t, { candidates, info: { regimenSuggestions: [{ ...suggestion, dose: '40 mg' }] } });
    h.edit(compact);
    await h.accept({ din: '00012345' });
    assert.match(h.document.getText(), /dose 40 mg route PO frequency 4-6H PRN strength 20 mg$/);
});

test('unknown or ambiguous catalog data leaves its inline field empty', async t => {
    const invalid = { ...items[0], routes: ['ORAL', 'RECTAL'], strength: '20 mg frequency 6H' };
    const candidates = { release, rxcui: bound.rxcui, rxnormDisplay: bound.display, items: [invalid] };
    const h = await harness(t, { candidates, info: { regimenSuggestions: [] } });
    h.edit(compact);
    await h.accept({ din: '00012345' });
    assert.equal(h.document.getText().split('\n').at(-1), 'Medication Morning:');
    assert.match(h.notices.at(-1), /route or strength/);
});
