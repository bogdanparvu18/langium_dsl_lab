import { afterEach, describe, expect, test, vi } from 'vitest';
import { EmptyFileSystem } from 'langium';
import { parseHelper } from 'langium/test';
import { CancellationTokenSource, type CompletionItem, type TextEdit } from 'vscode-languageserver';
import { createClinicalDslServices } from '../src/clinical-dsl-module.js';
import { ClinicalDslCompletionProvider } from '../src/clinical-dsl-completion-provider.js';
import { RxNormProductSearch, searchOptions, matchDefaultProduct, type RxNormSearchOptions } from '../src/rxnorm-product-search.js';
import type { Model } from '../src/generated/ast.js';

const defaultProducts = { Aspirin: { rxcui: '900001', din: '00012346' }, Metformin: { rxcui: '900003', din: '00012347' } };
const options = { defaultProducts, enabled: true, url: 'http://127.0.0.1:8765', release: '2026-10-05' };
// Synthetic identifiers and labels exercise binding, not actual RxNorm data.
const product = { rxcui: '900001', display: 'Aspirin fixture product', tty: 'SCD', release: options.release };
function response(extra = {}) {
    return new Response(JSON.stringify({ release: options.release, rxcui: product.rxcui, rxnormDisplay: product.display,
        items: [{ din: '00012346' }, { din: '00012345' }], ...extra }));
}
afterEach(() => vi.unstubAllGlobals());

describe('local RxNorm product search', () => {
    test('only accepts valid loopback origins and calendar releases', () => {
        expect(searchOptions(options)).toEqual(options);
        for (const url of ['https://127.0.0.1', 'http://example.com', 'http://127.0.0.1:8765/path', 'http://user:pass@localhost', 'http://localhost/?q=secret']) {
            expect(searchOptions({ ...options, url })).toBeUndefined();
        }
        expect(searchOptions({ ...options, release: '2026-02-30' })).toBeUndefined();
        expect(searchOptions({ ...options, release: '0000-01-01' })).toBeUndefined();
        expect(searchOptions({ ...options, enabled: false })).toBeUndefined();
    });

    test('only an unambiguous configured shortcut can identify an exact product', () => {
        expect(matchDefaultProduct('TYLe')?.rxcui).toBe('209459');
        expect(matchDefaultProduct('x', defaultProducts)).toBeUndefined();
        expect(matchDefaultProduct('', defaultProducts)).toBeUndefined();
        const samePrefix = { ...defaultProducts, 'Aspirin B': { rxcui: '900004', din: '00012344' } };
        expect(matchDefaultProduct('aspi', samePrefix)).toBeUndefined();
        expect(matchDefaultProduct('ASPIRIN', samePrefix)?.rxcui).toBe('900001');
        expect(matchDefaultProduct('', { Aspirin: defaultProducts.Aspirin })?.din).toBe('00012346');
        expect(matchDefaultProduct('aspi', { Aspirin: { din: '4' } })).toBeUndefined();
    });

    test('sends exact release and ID, verifies the configured DIN and caches by release', async () => {
        const fetcher = vi.fn(async (url: URL, _init?: RequestInit) => response({ release: url.searchParams.get('release') }));
        const search = new RxNormProductSearch(fetcher as unknown as typeof fetch, 0);
        expect((await search.search('ASPI', options))?.din).toBe('00012346');
        expect((await search.search('aspi', options))?.display).toBe(product.display);
        expect(fetcher).toHaveBeenCalledTimes(1);
        const request = fetcher.mock.calls[0][0];
        expect(request.pathname).toBe('/canadian-products');
        expect(fetcher.mock.calls[0][1]?.headers).toHaveProperty('X-Aurora-Client', 'vscode');
        expect([...request.searchParams.keys()].sort()).toEqual(['release', 'rxcui']);
        await search.search('aspi', { ...options, release: '2026-11-02' });
        expect(fetcher).toHaveBeenCalledTimes(2);
    });

    test('requires matching release, product, unique eligible DIN and canonical name', async () => {
        for (const payload of [
            { release: '2026-11-02' }, { rxcui: '123' }, { rxnormDisplay: '' }, { rxnormDisplay: 'bad\nlabel' }, { items: [{ din: 'another' }] },
            { items: [{ din: '00012346' }, { din: '00012346' }] }, { items: null }
        ]) {
            const search = new RxNormProductSearch(async () => response(payload), 0);
            expect(await search.search('aspi', options)).toBeUndefined();
        }
    });

    test('cancellation during debounce prevents the HTTP call', async () => {
        const fetcher = vi.fn(async () => response());
        const source = new CancellationTokenSource();
        const request = new RxNormProductSearch(fetcher, 100).search('aspi', options, source.token);
        source.cancel();
        expect(await request).toBeUndefined();
        expect(fetcher).not.toHaveBeenCalled();
        source.dispose();
    });

    test('short prefix, HTTP error and offline service return no product suggestions', async () => {
        const fetcher = vi.fn(async () => new Response('', { status: 503 }));
        const search = new RxNormProductSearch(fetcher, 0);
        expect(await search.search('a', options)).toBeUndefined();
        expect(fetcher).not.toHaveBeenCalled();
        expect(await search.search('aspi', options)).toBeUndefined();
        const offline = new RxNormProductSearch(async () => { throw Error('offline'); }, 0);
        expect(await offline.search('aspi', options)).toBeUndefined();
    });
});

async function complete(marked: string, mock = async () => response(), settings: RxNormSearchOptions = options) {
    vi.stubGlobal('fetch', mock);
    const offset = marked.indexOf('|');
    const text = marked.slice(0, offset) + marked.slice(offset + 1);
    const services = createClinicalDslServices(EmptyFileSystem);
    const provider = services.ClinicalDsl.lsp.CompletionProvider as ClinicalDslCompletionProvider;
    provider.configureRxNorm(settings);
    const document = await parseHelper<Model>(services.ClinicalDsl)(text, { validation: true });
    const result = await provider.getCompletion(document, { textDocument: { uri: document.uri.toString() }, position: document.textDocument.positionAt(offset) });
    const item = result?.items.find(candidate => candidate.detail?.includes('RxCUI'));
    return { document, services, provider, result, item, text, offset };
}

function apply(item: CompletionItem, document: Awaited<ReturnType<typeof complete>>['document']): string {
    const edits = [item.textEdit as TextEdit, ...(item.additionalTextEdits ?? [])];
    const spans = edits.map(edit => ({ start: document.textDocument.offsetAt(edit.range.start), end: document.textDocument.offsetAt(edit.range.end), text: edit.newText }))
        .sort((a, b) => b.start - a.start);
    let text = document.textDocument.getText();
    for (let i = 0; i < spans.length; i++) {
        if (i) expect(spans[i].end).toBeLessThanOrEqual(spans[i - 1].start);
        text = text.slice(0, spans[i].start) + spans[i].text + text.slice(spans[i].end);
    }
    return text;
}

describe('product completion transactions', () => {
    test.each([
        ['aspi|', 'Med1'], ['Medication MyAlias: aspi|', 'MyAlias'], ['medication aspi|', 'Med1'],
        ['Medication MyAlias:\n  aspi|', 'MyAlias'],
        ['Medication MyAlias: product "aspi|rin" rxcui "900002"', 'MyAlias'],
        ['Medication MyAlias: rxcui \'aspi|rin\' rxnormRelease "2025-01-01"', 'MyAlias'],
        ['Medication aspi|: rxcui', 'aspi']
    ])('applies the default outside the Medication line in %s', async (draft, alias) => {
        const result = await complete(draft);
        expect(result.item).toBeDefined();
        const text = apply(result.item!, result.document);
        expect(text).toContain(`// @rxnorm ${alias} 900001 2026-10-05 00012346 "Aspirin fixture product"`);
        const declaration = text.split('\n').find(l => /^medication/i.test(l));
        expect(declaration).not.toMatch(/rxcui|product "|rxnormRelease/i);
        expect(text.endsWith('\n')).toBe(true);
        const parsed = await parseHelper<Model>(result.services.ClinicalDsl)(text);
        expect(parsed.parseResult.parserErrors).toEqual([]);
        expect(parsed.parseResult.value.medication[0]).toMatchObject({ name: alias, rxcui: '900001', productName: product.display });
        expect(result.item?.command?.arguments?.[0]).toMatchObject({ alias, display: product.display, din: '00012346' });
    });

    test('a single default can be applied at an empty colon without losing CRLF or user indentation', async () => {
        const result = await complete('Patient A: age 42, condition Demo\r\n  Medication Morning:   |',
            undefined, { ...options, defaultProducts: { Aspirin: defaultProducts.Aspirin } });
        expect(result.item).toBeDefined();
        const edited = apply(result.item!, result.document);
        expect(edited).toContain('\r\n  // @rxnorm Morning');
        expect(edited).toMatch(/\r\n  Medication Morning:\r\n$/);
        const ambiguous = await complete('Medication Morning: |');
        expect(ambiguous.item).toBeUndefined();
    });

    test('changing an already compact order replaces its identity and removes the old monograph source', async () => {
        const old = '// @rxnorm Morning 900002 2026-10-05 00055555 "Old product"\n' +
            '// @monograph Morning 900002 2026-10-05 00055555 ' + 'c'.repeat(64) + '\n';
        const result = await complete(old + 'Medication Morning: dose 20mg route PO frequency QD aspi|');
        const text = apply(result.item!, result.document);
        expect(text.match(/@rxnorm/g)).toHaveLength(1);
        expect(text).not.toMatch(/900002|00055555|@monograph|Old product/);
        const parsed = await parseHelper<Model>(result.services.ClinicalDsl)(text);
        expect(parsed.parseResult.value.medication[0]).toMatchObject({ name: 'Morning', productName: product.display, amount: 20 });
    });

    test('creates a collision-free alias from a standalone prefix between declarations', async () => {
        const prefix = 'Medication MED1: dose 1mg route PO frequency QD\nPatient Alice: age 45, condition Fever\n';
        const suffix = '\nMedication med2: dose 2mg route PO frequency QD\nPlan MorningPlan: for Alice prescribe Med3';
        const result = await complete(prefix + 'aspi|rin' + suffix);
        expect(apply(result.item!, result.document)).toBe(prefix + '// @rxnorm Med3 900001 2026-10-05 00012346 "Aspirin fixture product"\nMedication Med3:' + suffix);
    });

    test('retains existing fields, comments and plan aliases when replacing an inline identity', async () => {
        const result = await complete('Medication Morning: PRODUCT "Old", rxnormRelease /* provenance */ "2025-01-06",\n' +
            'rxcui "aspi|", dose 10mg route PO frequency BID\nPlan P: prescribe Morning for A');
        const changed = apply(result.item!, result.document);
        expect(changed).toContain('/* provenance */');
        expect(changed).toContain('dose 10mg route PO frequency BID');
        expect(changed).toContain('prescribe Morning');
        expect(changed).not.toMatch(/rxnormRelease|product "Old"|rxcui "/i);
        const parsed = await parseHelper<Model>(result.services.ClinicalDsl)(changed);
        expect(parsed.parseResult.parserErrors).toEqual([]);
        expect(parsed.parseResult.value.medication[0]).toMatchObject({ name: 'Morning', rxcui: product.rxcui, amount: 10 });
    });

    test('keeps an exact Canadian label including quotes, whitespace and Unicode', async () => {
        const display = 'Aspirin "A" \\ B  /  [O\'Brien] µg';
        const result = await complete('Medication product: doseForm Oral Tablet rxcui "aspi|"', async () => response({ rxnormDisplay: display }));
        const parsed = await parseHelper<Model>(result.services.ClinicalDsl)(apply(result.item!, result.document));
        expect(parsed.parseResult.value.medication[0]).toMatchObject({ name: 'product', productName: display, rxcui: product.rxcui });
    });

    test('bare mixed-case prefix between administration fields resolves the configured identity', async () => {
        const result = await complete('Medication Morning: dose 20mg, mEtF|ormin route IV frequency PRN',
            async () => response({ rxnormDisplay: 'Metformin fixture tablet', rxcui: '900003', items: [{ din: '00012347' }] }));
        expect(result.item?.label).toBe('Metformin');
        const parsed = await parseHelper<Model>(result.services.ClinicalDsl)(apply(result.item!, result.document));
        expect(parsed.parseResult.parserErrors).toEqual([]);
        expect(parsed.parseResult.value.medication[0]).toMatchObject({ name: 'Morning', rxcui: '900003', amount: 20, route: 'IV', frequency: 'PRN' });
    });

    test('does not query from patient names, plan references, comments or values', async () => {
        for (const source of ['Patient aspi|: age 1, condition Fever', 'Plan P: prescribe aspi| for A',
            'Patient P: age 45, condition aspi|', 'show aspi|', '// medication aspi|',
            'Medication Morning: /* aspi| */', 'medication Demo: doseForm "aspi|"',
            'Medication Demo: doseForm Oral aspi|', 'Medication Demo: route aspi|',
            'Medication Demo: frequency aspi|', 'Medication Demo: dose aspi|', 'Medication Demo: strength "aspi|"',
            'Medication Demo: route\naspi|', 'Plan P: prescribe\naspi|']) {
            const mock = vi.fn(async () => response());
            const result = await complete(source, mock);
            expect(result.item).toBeUndefined();
            expect(mock).not.toHaveBeenCalled();
        }
    });

    test('offline search retains existing grammar completion', async () => {
        const result = await complete('medication De|', async () => { throw Error('offline'); });
        expect(result.item).toBeUndefined();
        result.provider.configureRxNorm({ ...options, enabled: false });
        const baseline = await result.provider.getCompletion(result.document, { textDocument: { uri: result.document.uri.toString() },
            position: result.document.textDocument.positionAt(result.offset) });
        expect(result.result?.items).toEqual(baseline?.items);
        expect(result.result?.isIncomplete).toBe(true);
    });
});
