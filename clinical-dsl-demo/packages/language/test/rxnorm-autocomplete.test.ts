import { afterEach, describe, expect, test, vi } from 'vitest';
import { EmptyFileSystem } from 'langium';
import { parseHelper } from 'langium/test';
import { CancellationTokenSource, type CompletionItem, type TextEdit } from 'vscode-languageserver';
import { createClinicalDslServices } from '../src/clinical-dsl-module.js';
import { ClinicalDslCompletionProvider } from '../src/clinical-dsl-completion-provider.js';
import { RxNormProductSearch, searchOptions, matchDefaultProduct, productLookupTarget, type RxNormSearchOptions } from '../src/rxnorm-product-search.js';
import { readMonographSource } from '../src/monograph-source.js';
import type { Model } from '../src/generated/ast.js';

const defaultProducts = { Aspirin: { rxcui: '900001', din: '00012346' }, Metformin: { rxcui: '900003', din: '00012347' } };
const options = { defaultProducts, enabled: true, url: 'http://127.0.0.1:8765', release: '2026-10-05' };
// Synthetic identifiers and labels exercise binding, not actual RxNorm data.
const product = { rxcui: '900001', display: 'Aspirin fixture product', tty: 'SCD', release: options.release };
function response(extra = {}) {
    return new Response(JSON.stringify({ release: options.release, rxcui: product.rxcui, rxnormDisplay: product.display,
        items: [{ din: '00012346', ingredientNames: ['aspirin'] }, { din: '00012345', ingredientNames: ['other'] }], ...extra }));
}
const discovered = { rxcui: '900018', din: '00012348', display: 'Synthetic 25 mg Tablet [Brand X]',
    ingredientNames: ['synthetic ingredient'], routes: ['ORAL'], strength: '25 mg', brandName: 'Brand X' };
function discovery(query: string, status = 'selected', item: unknown = discovered) {
    return new Response(JSON.stringify({ release: options.release, query, status, ...(status === 'selected' ? { item, reason: 'Synthetic catalog selection rule.', regimenVerified: true } : {}) }));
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
        expect(matchDefaultProduct('TYLe')).toBeUndefined();
        expect(productLookupTarget('TYLe')).toEqual({ kind: 'catalog', query: 'tyle' });
        expect(productLookupTarget('', undefined, 'aspirin')).toEqual({ kind: 'catalog', query: 'aspirin' });
        expect(productLookupTarget('', undefined)).toBeUndefined();
        expect(matchDefaultProduct('x', defaultProducts)).toBeUndefined();
        expect(matchDefaultProduct('', defaultProducts)).toBeUndefined();
        const samePrefix = { ...defaultProducts, 'Aspirin B': { rxcui: '900004', din: '00012344' } };
        expect(matchDefaultProduct('aspi', samePrefix)).toBeUndefined();
        expect(productLookupTarget('', { ...samePrefix, Metformin: { ...defaultProducts.Metformin, default: true } }, 'aspi')).toBeUndefined();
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
            { items: [{ din: '00012346' }, { din: '00012346' }] }, { items: null }, { items: [{ din: '00012346' }] }, { items: [{ din: '00012346', ingredientNames: [] }] }
        ]) {
            const search = new RxNormProductSearch(async () => response(payload), 0);
            expect(await search.search('aspi', options)).toBeUndefined();
        }
    });

    test('uses only the verified selected DIN ingredient names even when the shortcut is a brand', async () => {
        const search = new RxNormProductSearch(async () => response(), 0);
        const brand = { ...defaultProducts.Aspirin, substances: ['aspirin'] };
        const settings = { ...options, defaultProducts: { ExampleBrand: brand } };
        const found = await search.search('aspi', settings);
        expect(found?.name).toBe('ExampleBrand');
        expect(found?.ingredientNames).toEqual(['aspirin']);
        expect((await search.search('example', settings))?.ingredientNames).toEqual(['aspirin']);
        const stale = { ...options, defaultProducts: { ExampleBrand: { ...brand, substances: ['other'] } } };
        expect(await search.search('example', stale)).toBeUndefined();
    });

    test('discovers unconfigured products from only the normalized prefix, caches by release and echoes the verified query', async () => {
        const fetcher = vi.fn(async (url: URL, init?: RequestInit) => {
            expect(url.pathname).toBe('/default-product');
            expect([...url.searchParams.keys()].sort()).toEqual(['q', 'release']);
            expect(init?.headers).toHaveProperty('X-Aurora-Client', 'vscode');
            return discovery(url.searchParams.get('q')!);
        });
        const search = new RxNormProductSearch(fetcher as unknown as typeof fetch, 0);
        const result = await search.search('BrAnD   X', options);
        expect(result).toMatchObject({ display: discovered.display, rxcui: discovered.rxcui, din: discovered.din,
            ingredientNames: discovered.ingredientNames, presentation: { routes: ['ORAL'], strength: '25 mg' }, lookupQuery: 'brand x' });
        expect(await search.search('BRAND X', options)).toEqual(result);
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(await search.search('BRAND X', { ...options, release: '2026-11-02' })).toBeUndefined();
        expect(fetcher).toHaveBeenCalledTimes(2);
    });

    test('explicit strengths choose the catalog over a workspace shortcut on every request and use separate cache entries', async () => {
        const calls: Array<[string | undefined, string | null, string | null, string | null]> = [];
        const fetcher = async (url: URL, init?: RequestInit) => {
            expect(url.pathname).toBe('/default-product');
            calls.push([init?.method, url.searchParams.get('q'), url.searchParams.get('strength'), url.searchParams.get('rxcui')]);
            return discovery('aspi', 'selected', { ...discovered, strength: url.searchParams.get('strength') === '0.025 g' ? '25 MG' : '50 mg' });
        };
        const search = new RxNormProductSearch(fetcher as unknown as typeof fetch, 0);
        const first = await search.search('AsPi 0.025G', options);
        expect(first).toMatchObject({ rxcui: discovered.rxcui, lookupMode: 'catalog', presentation: { strength: '25 MG' } });
        expect(await search.search('aspi\t0.025 g', options, undefined, undefined, true, first!.rxcui)).toEqual(first);
        expect(await search.search('aspi 50mg', options)).toMatchObject({ presentation: { strength: '50 mg' } });
        expect(calls).toEqual([['GET', 'aspi', '0.025 g', null], ['POST', 'aspi', '0.025 g', discovered.rxcui],
            ['GET', 'aspi', '50 mg', null]]);
    });

    test('a stale service cannot return a different mass, a rounded value or a concentration for a qualified search', async () => {
        for (const value of ['24.99999999999999999 mg', '25 mg/mL', undefined, '50 mg']) {
            for (const phase of ['GET', 'POST']) {
                const fetcher = async (_url: URL, init?: RequestInit) =>
                    discovery('brand', 'selected', { ...discovered, strength: init?.method === phase ? value : '0.025 g' });
                const search = new RxNormProductSearch(fetcher as unknown as typeof fetch, 0);
                expect(await search.search('brand 25000 mcg', options, undefined, undefined, true)).toBeUndefined();
            }
        }
    });

    test('a cold preview cannot decide the final DIN: commit confirms the same RxCUI and reads the returned presentation', async () => {
        const get = { ...discovered, din: '00000010' };
        const post = { ...discovered, din: '00000020' };
        const fetcher = vi.fn(async (url: URL, init?: RequestInit) => {
            const confirm = init?.method === 'POST';
            expect(url.searchParams.get('rxcui')).toBe(confirm ? discovered.rxcui : null);
            return new Response(JSON.stringify({ release: options.release, query: 'brand', status: 'selected',
                regimenVerified: confirm, item: confirm ? post : get }));
        });
        const search = new RxNormProductSearch(fetcher as unknown as typeof fetch, 0);
        expect(await search.search('brand', options)).toMatchObject({ din: get.din, lookupMode: 'catalog', regimenVerified: false });
        expect(await search.search('brand', options, undefined, undefined, true, '999')).toBeUndefined();
        expect(fetcher).toHaveBeenCalledTimes(1);
        expect(await search.search('brand', options, undefined, undefined, true, get.rxcui)).toMatchObject({ din: post.din, regimenVerified: true });
        expect(await search.search('brand', options, undefined, undefined, true, get.rxcui)).toMatchObject({ din: post.din, regimenVerified: true });
        expect(fetcher.mock.calls.map(([, init]) => init?.method)).toEqual(['GET', 'POST', 'POST']);
    });

    test('a confirmed presentation cannot switch RxCUI or bind an ambiguous response', async () => {
        for (const invalid of [{ item: { ...discovered, rxcui: '123' } }, { status: 'ambiguous', item: null }]) {
            const fetcher = async (_url: URL, init?: RequestInit) => new Response(JSON.stringify({
                release: options.release, query: 'brand', status: 'selected', regimenVerified: true,
                ...(init?.method === 'POST' ? invalid : { item: discovered })
            }));
            const search = new RxNormProductSearch(fetcher as unknown as typeof fetch, 0);
            expect(await search.search('brand', options, undefined, undefined, true)).toBeUndefined();
        }
    });

    test('catalog results must match the request and identify one exact supported Canadian presentation', async () => {
        for (const invalid of [
            { query: 'different' }, { release: '2026-11-02' }, { status: 'ambiguous' }, { status: 'unsupported' },
            { status: 'not-found' }, { item: [discovered, discovered] }, { item: { ...discovered, din: '4' } },
            { item: { ...discovered, ingredientNames: [] } }, { item: { ...discovered, routes: 'ORAL' } }
        ]) {
            const search = new RxNormProductSearch(async () => new Response(JSON.stringify({
                query: 'brand x', release: options.release, status: 'selected', regimenVerified: true, item: discovered, ...invalid
            })), 0);
            expect(await search.search('brand x', options)).toBeUndefined();
        }
    });

    test('only a definitive unknown empty header can use a fallback preference', async () => {
        const configured = { ...options, defaultProducts: { Aspirin: defaultProducts.Aspirin } };
        for (const status of ['selected', 'not-found', 'ambiguous', 'unsupported', 'unknown']) {
            const fetcher = vi.fn(async (url: URL) => url.pathname === '/default-product' ? discovery('brand', status) : response());
            const search = new RxNormProductSearch(fetcher as unknown as typeof fetch, 0);
            const header = await search.search('', configured, undefined, 'Brand');
            expect(fetcher).toHaveBeenCalledTimes(status === 'not-found' ? 2 : 1);
            expect(header?.din).toBe(status === 'selected' ? discovered.din : status === 'not-found' ? '00012346' : undefined);
            const typed = await search.search('brand', configured);
            expect(typed?.din).toBe(status === 'selected' ? discovered.din : undefined);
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

    test('native product lookups distinguish connection, release, catalog and endpoint failures from an actual miss', async () => {
        const native = (search: RxNormProductSearch) => search.search('example', options, undefined, undefined, false, undefined, true);
        for (const [status, code, detail] of [
            [404, 'NOT_FOUND', 'matching Scala checkout'],
            [404, 'RXNORM_RELEASE_UNAVAILABLE', options.release],
            [503, 'DPD_UNAVAILABLE', 'DPD'],
            [503, 'SEARCH_UNAVAILABLE', 'PostgreSQL']
        ] as const) {
            const search = new RxNormProductSearch(async () => Response.json({ code }, { status }), 0);
            await expect(native(search)).rejects.toThrow(detail);
        }
        const oldReply = new RxNormProductSearch(async () => Response.json({
            release: options.release, query: 'example', status: 'selected', item: discovered
        }), 0);
        await expect(native(oldReply)).rejects.toThrow('incompatible catalog response');
        let offline = true;
        const search = new RxNormProductSearch(async () => {
            if (offline) throw new TypeError('fetch failed');
            return discovery('example', 'not-found');
        }, 0);
        await expect(native(search)).rejects.toThrow('Cannot reach');
        offline = false;
        await expect(native(search)).resolves.toBeUndefined();
    });

    test('reports timeouts while user cancellations remain silent', async () => {
        const stalled = new RxNormProductSearch(async (_url, init) => {
            const signal = init!.signal!;
            await new Promise<void>((_, reject) => {
                signal.addEventListener('abort', () => reject(signal.reason), { once: true });
            });
            return discovery('example');
        }, 0, 20);
        const canceled = new CancellationTokenSource();
        const lookup = () => stalled.search('example', options, canceled.token, undefined, false, undefined, true);
        await expect(lookup()).rejects.toThrow('timed out');
        const request = lookup();
        canceled.cancel();
        await expect(request).resolves.toBeUndefined();
        canceled.dispose();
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

async function complete(marked: string, mock: (url: URL) => Promise<Response> = async url =>
    url.pathname === '/default-product' ? discovery(url.searchParams.get('q')!, 'not-found') : response(), settings: RxNormSearchOptions = options) {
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
        ['aspi|', 'aspirin'], ['Medication MyAlias: aspi|', 'aspirin'], ['medication aspi|', 'aspirin'],
        ['Medication MyAlias:\n  aspi|', 'aspirin'],
        ['Medication MyAlias: product "aspi|rin" rxcui "900002"', 'aspirin'],
        ['Medication MyAlias: rxcui \'aspi|rin\' rxnormRelease "2025-01-01"', 'aspirin'],
        ['Medication aspi|: rxcui', 'aspirin']
    ])('applies the default outside the Medication line in %s', async (draft, alias) => {
        const result = await complete(draft);
        expect(result.item).toBeDefined();
        const text = apply(result.item!, result.document);
        expect(text).toContain(`// @rxnorm ${alias} 900001 2026-10-05 00012346 "Aspirin fixture product"`);
        const declaration = text.split('\n').find(l => /^medication/i.test(l));
        expect(declaration).toContain(alias + ':');
        expect(declaration).not.toMatch(/rxcui|product "|rxnormRelease/i);
        expect(text.endsWith('\n')).toBe(true);
        const parsed = await parseHelper<Model>(result.services.ClinicalDsl)(text);
        expect(parsed.parseResult.parserErrors).toEqual([]);
        expect(parsed.parseResult.value.medication[0]).toMatchObject({ name: alias, rxcui: '900001', productName: product.display });
        expect(result.item?.command?.arguments?.[0]).toMatchObject({ alias, display: product.display, din: '00012346' });
    });

    test.each(['tyl|', 'Medication tyle|', 'Medication tyl|:', 'Medication tyle:|', 'Medication Draft: tyle|'])(
        'discovers a new substance without a configured product for %s', async draft => {
            const result = await complete(draft, async url => discovery(url.searchParams.get('q')!), { ...options, defaultProducts: {} });
            expect(result.item?.data?.lookupQuery).toMatch(/^tyl/);
            expect(result.item?.data?.selectionReason).toBe('Synthetic catalog selection rule.');
            const after = apply(result.item!, result.document);
            expect(after).toContain('Medication synthetic_ingredient:');
            expect(after).toContain('900018 2026-10-05 00012348');
        }
    );

    test.each([
        ['tyl 25mg|', 'Medication synthetic_ingredient:'],
        ['Medication tyl 25 MG|', 'Medication synthetic_ingredient:'],
        ['Medication tyl 25mg| : route PO', 'Medication synthetic_ingredient: route PO'],
        ['Medication Draft: tyl 25mg| dose 3mg', 'Medication synthetic_ingredient: dose 3mg'],
        ['Medication Draft: dose 3mg, tyl 25 mg|, route PO', 'Medication synthetic_ingredient: dose 3mg,  route PO'],
        ['Patient A: age 42, condition Demo\r\n  tyl 25mg|\r\nshow P', '  Medication synthetic_ingredient:']
    ])('replaces the complete temporary name and strength in %s', async (draft, line) => {
        const result = await complete(draft, async url => {
            expect(url.pathname).toBe('/default-product');
            expect(url.searchParams.get('q')).toBe('tyl');
            expect(url.searchParams.get('strength')).toBe('25 mg');
            return discovery('tyl');
        }, { ...options, defaultProducts: {} });
        expect(result.item).toBeDefined();
        const edited = apply(result.item!, result.document);
        expect(edited.split(/\r?\n/)).toContain(line);
        expect(edited).not.toMatch(/\btyl\b/i);
        const parsed = await parseHelper<Model>(result.services.ClinicalDsl)(edited);
        expect(parsed.parseResult.parserErrors).toEqual([]);
        expect(parsed.parseResult.value.medication[0].amount).toBe(draft.includes('dose 3mg') ? 3 : undefined);
    });

    test.each(['Patient tyl 25 mg|', 'Plan P: prescribe tyl 25mg| for A',
        'Medication Draft: dose 25mg|', 'Medication Draft: strength 25 mg|',
        'Medication Draft: doseForm tyl 25mg|', 'tyl 0 mg|', 'tyl 25mg|/5ml',
        '// tyl 25mg|', 'Medication ty|l 25mg', 'Medication Draft: frequency tyl 25mg|',
        'Medication tyl 25mg|/5ml', 'Medication tyl 25mg/5ml|', 'Medication tyl 25mg| 300mg',
        'Medication tyl 25mg 300mg|', 'Medication tyl 25mg| - 50mg', 'tyl 25\nmg|'])(
        'a product strength search cannot consume unrelated text in %s', async draft => {
            const mock = vi.fn(async () => discovery('tyl'));
            const result = await complete(draft, mock, { ...options, defaultProducts: {} });
            expect(result.item).toBeUndefined();
            expect(mock).not.toHaveBeenCalled();
        }
    );

    test('a single default can be applied at an empty colon without losing CRLF or user indentation', async () => {
        const result = await complete('Patient A: age 42, condition Demo\r\n  Medication Morning:   |',
            undefined, { ...options, defaultProducts: { Aspirin: defaultProducts.Aspirin } });
        expect(result.item).toBeDefined();
        const edited = apply(result.item!, result.document);
        expect(edited).toContain('\r\n  // @rxnorm aspirin');
        expect(edited).toMatch(/\r\n  Medication aspirin:\r\n$/);
        const ambiguous = await complete('Medication Morning: |');
        expect(ambiguous.item).toBeUndefined();
    });

    test('an empty header bearing an ingredient selects its own product even when a different product is preferred', async () => {
        const configured = { ...options, defaultProducts: {
            ExampleBrand: { ...defaultProducts.Aspirin, substances: ['aspirin'] },
            Metformin: { ...defaultProducts.Metformin, default: true }
        } };
        const result = await complete('Medication aspirin:|', undefined, configured);
        expect(result.item?.command?.arguments?.[0]).toMatchObject({ alias: 'aspirin', rxcui: product.rxcui, din: '00012346' });
    });

    test('changing an already compact order replaces its identity and removes the old monograph source', async () => {
        const old = '// @rxnorm Morning 900002 2026-10-05 00055555 "Old product"\n' +
            '// @monograph Morning 900002 2026-10-05 00055555 ' + 'c'.repeat(64) + '\n';
        const result = await complete(old + 'Medication Morning: dose 20mg route PO frequency QD aspi|');
        const text = apply(result.item!, result.document);
        expect(text.match(/@rxnorm/g)).toHaveLength(1);
        expect(text).not.toMatch(/900002|00055555|@monograph|Old product/);
        const parsed = await parseHelper<Model>(result.services.ClinicalDsl)(text);
        expect(parsed.parseResult.value.medication[0]).toMatchObject({ name: 'aspirin', productName: product.display, amount: 20 });
    });

    test('a matching pinned monograph follows its substance name on rename', async () => {
        const prefix = '// @rxnorm Morning 900001 2026-10-05 00012346 "Aspirin fixture product"\n' +
            '// @monograph Morning 900001 2026-10-05 00012346 ' + 'c'.repeat(64) + '\n';
        const result = await complete(prefix + 'Medication Morning: aspi|');
        const after = apply(result.item!, result.document);
        expect(after).toContain('// @monograph aspirin 900001 2026-10-05 00012346 ' + 'c'.repeat(64));
        expect(after).not.toContain('Morning');
        const parsed = await parseHelper<Model>(result.services.ClinicalDsl)(after, { validation: true });
        expect(readMonographSource(parsed.parseResult.value.medication[0]).status).toBe('selected');
    });

    test('preserves all canonical ingredients and comments, independently of shortcut, brand or draft alias', async () => {
        const result = await complete('Medication MyAlias /* keep */\t  : aspi| route PO', async () => response({
            items: [{ din: '00012346', ingredientNames: ['codeine phosphate', 'acetaminophen'] }]
        }));
        expect(apply(result.item!, result.document)).toContain('Medication codeine_phosphate_acetaminophen /* keep */: route PO');
    });

    test('creates a collision-free alias from a standalone prefix between declarations', async () => {
        const prefix = 'Medication ASPIRIN: dose 1mg route PO frequency QD\nPatient Alice: age 45, condition Fever\n';
        const suffix = '\nMedication aSpIrIn_2: dose 2mg route PO frequency QD\nPlan MorningPlan: for Alice prescribe aspirin_3';
        const result = await complete(prefix + 'aspi|rin' + suffix);
        expect(apply(result.item!, result.document)).toBe(prefix + '// @rxnorm aspirin_3 900001 2026-10-05 00012346 "Aspirin fixture product"\nMedication aspirin_3:' + suffix);
    });

    test('a Plan prescribing this declaration from another file is protected during completion', async () => {
        vi.stubGlobal('fetch', async () => response());
        const services = createClinicalDslServices(EmptyFileSystem);
        const parse = parseHelper<Model>(services.ClinicalDsl);
        const source = 'Medication Morning: aspi';
        const order = await parse(source, { documentUri: 'file:///workspace/medication.clinical', validation: true });
        const external = await parse('Patient A: age 45, condition Demo\nPlan P: prescribe Morning for A',
            { documentUri: 'file:///workspace/external.clinical', validation: true });
        expect(external.parseResult.value.plan[0].medication.ref).toBe(order.parseResult.value.medication[0]);
        const provider = services.ClinicalDsl.lsp.CompletionProvider as ClinicalDslCompletionProvider;
        provider.configureRxNorm(options);
        const result = await provider.getCompletion(order, { textDocument: { uri: order.uri.toString() }, position: order.textDocument.positionAt(source.length) });
        expect(result?.items.some(i => i.command?.command === 'clinical-dsl.monograph.afterAcceptance')).toBe(false);
    });

    test('renames only medication references, retaining existing fields, comments and patient names', async () => {
        const result = await complete('Medication Morning: PRODUCT "Old", rxnormRelease /* provenance */ "2025-01-06",\n' +
            'rxcui "aspi|", dose 10mg route PO frequency BID\nPatient Morning: age 45, condition Morning\nPlan P: prescribe mORning for Morning');
        const changed = apply(result.item!, result.document);
        expect(changed).toContain('/* provenance */');
        expect(changed).toContain('Medication aspirin:');
        expect(changed).toContain('dose 10mg route PO frequency BID');
        expect(changed).toContain('prescribe aspirin for Morning');
        expect(changed).toContain('Patient Morning: age 45, condition Morning');
        expect(changed).not.toMatch(/rxnormRelease|product "Old"|rxcui "/i);
        const parsed = await parseHelper<Model>(result.services.ClinicalDsl)(changed);
        expect(parsed.parseResult.parserErrors).toEqual([]);
        expect(parsed.parseResult.value.medication[0]).toMatchObject({ name: 'aspirin', rxcui: product.rxcui, amount: 10 });
    });

    test('keeps an exact Canadian label including quotes, whitespace and Unicode', async () => {
        const display = 'Aspirin "A" \\ B  /  [O\'Brien] µg';
        const result = await complete('Medication product: doseForm Oral Tablet rxcui "aspi|"', async () => response({ rxnormDisplay: display }));
        const parsed = await parseHelper<Model>(result.services.ClinicalDsl)(apply(result.item!, result.document));
        expect(parsed.parseResult.value.medication[0]).toMatchObject({ name: 'aspirin', productName: display, rxcui: product.rxcui });
    });

    test('bare mixed-case prefix between administration fields resolves the configured identity', async () => {
        const result = await complete('Medication Morning: dose 20mg, mEtF|ormin route IV frequency PRN',
            async () => response({ rxnormDisplay: 'Metformin fixture tablet', rxcui: '900003', items: [{ din: '00012347', ingredientNames: ['metformin'] }] }));
        expect(result.item?.label).toBe('Metformin');
        const parsed = await parseHelper<Model>(result.services.ClinicalDsl)(apply(result.item!, result.document));
        expect(parsed.parseResult.parserErrors).toEqual([]);
        expect(parsed.parseResult.value.medication[0]).toMatchObject({ name: 'metformin', rxcui: '900003', amount: 20, route: 'IV', frequency: 'PRN' });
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
