import type { CancellationToken } from 'vscode-languageserver';

export interface RxNormSearchOptions { enabled: boolean; url: string; release: string; defaultProducts?: unknown }
type ProductId = { rxcui: string; din: string };
interface ProductPreference extends ProductId { substances?: string[]; default?: boolean }
interface Presentation { routes: string[]; strength?: string }
export interface RxNormProduct extends ProductId {
    name: string; display: string; release: string; ingredientNames: string[]; presentation?: Presentation; lookupQuery?: string; selectionReason?: string; lookupMode?: 'catalog' | 'configured'; regimenVerified?: boolean
}

interface Preference extends ProductId { name: string; substances: string[] }
export type ProductLookupTarget =
    | ({ kind: 'configured'; query: string } & Preference)
    | { kind: 'catalog'; query: string; strength?: string; fallback?: Preference };

const normalize = (text: string) => text.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase();
const unsafeText = /[\u0000-\u001f\u007f\u2028\u2029]/;

function validNames(value: unknown): value is string[] {
    return Array.isArray(value) && value.length > 0 && value.every(name =>
        typeof name === 'string' && name.trim().length > 0 && name.length <= 200 && !unsafeText.test(name));
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validId<T extends Partial<ProductId>>(id: T): id is T & ProductId {
    return typeof id.rxcui === 'string' && /^[1-9][0-9]{0,19}$/.test(id.rxcui) &&
        typeof id.din === 'string' && /^[0-9]{8}$/.test(id.din);
}

function validPreference(value: unknown): value is ProductPreference {
    if (!isRecord(value) || !validId(value)) return false;
    const id = value as Partial<ProductPreference>;
    return (id.default === undefined || typeof id.default === 'boolean') &&
        (id.substances === undefined || validNames(id.substances));
}

/** A document search can name an ingredient or brand and an explicit product strength, e.g. "brand 0.5 g". */
export function qualifiedProductSearch(input: string): { query: string; strength: string } | undefined {
    if (input.length > 100) return;
    const match = /^([a-z_][\w-]+)[ \t]+(\d+(?:\.\d+)?)[ \t]*(mcg|mg|g)$/i.exec(input);
    if (!match || !/[1-9]/.test(match[2])) return;
    return { query: match[1].toLowerCase(), strength: match[2] + ' ' + match[3].toLowerCase() };
}

/** Decimal coefficient and power of ten in micrograms; preserve precision across unit conversions. */
function massKey(input: unknown): string | undefined {
    if (typeof input !== 'string' || input.length > 100) return;
    const match = /^(\d+)(?:\.(\d+))?\s*(mcg|mg|g)$/i.exec(input.trim());
    if (!match) return;
    const fraction = match[2] ?? '';
    const digits = (match[1] + fraction).replace(/^0+/, '');
    if (!digits) return;
    const coefficient = digits.replace(/0+$/, '');
    const exponent = ({ g: 6, mg: 3, mcg: 0 } as const)[match[3].toLowerCase() as 'g' | 'mg' | 'mcg'];
    return coefficient + 'e' + (exponent + digits.length - coefficient.length - fraction.length);
}

export function matchesRequestedStrength(request: string, actual: unknown): boolean {
    const key = massKey(request);
    return key !== undefined && key === massKey(actual);
}

/** Tell the editor what can be resolved without trusting a catalog identity before the server replies. */
export function productLookupTarget(prefix: string, configured: unknown = {}, emptyHeader?: string): ProductLookupTarget | undefined {
    if (!isRecord(configured) || (emptyHeader && unsafeText.test(emptyHeader))) return undefined;
    const qualified = qualifiedProductSearch(prefix);
    if (qualified) return { kind: 'catalog', ...qualified };
    if (unsafeText.test(prefix)) return undefined;
    const typed = normalize(prefix);
    const header = normalize(emptyHeader ?? '');
    if ((typed && typed.length < 2) || typed.length > 100 || (!typed && header.length > 100)) return undefined;
    const query = typed || (header.length >= 2 ? header : '');
    const options = Object.entries(configured).map(([name, value]) => {
        const preference: Preference | undefined = name.trim() && name.length <= 100 && !unsafeText.test(name) && validPreference(value)
            ? { name, rxcui: value.rxcui, din: value.din, substances: (value.substances ?? []).map(normalize) } : undefined;
        return { keys: [normalize(name), ...(preference?.substances ?? [])], preference, preferred: isRecord(value) && value.default === true };
    });
    if (query) {
        const exact = options.filter(option => option.keys.includes(query));
        const matches = exact.length ? exact : options.filter(option => option.keys.some(name => name.startsWith(query)));
        if (matches.length) {
            const match = matches.length === 1 && matches[0].preference;
            return match ? { kind: 'configured', query, ...match } : undefined;
        }
    }
    const preferred = options.length === 1 ? options : options.filter(option => option.preferred);
    const fallback = preferred.length === 1 ? preferred[0].preference : undefined;
    if (!query) return fallback && { kind: 'configured', query, ...fallback };
    return !typed && fallback ? { kind: 'catalog', query, fallback } : { kind: 'catalog', query };
}

export function matchDefaultProduct(prefix: string, configured?: unknown) {
    return matchDefaultProductAt(prefix, configured);
}

export function matchDefaultProductAt(prefix: string, configured?: unknown, emptyHeader?: string) {
    const target = productLookupTarget(prefix, configured, emptyHeader);
    return target?.kind === 'configured' ? target : undefined;
}

/** Only a loopback terminology endpoint is accepted. No source document is sent. */
export function searchOptions(value: unknown): RxNormSearchOptions | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const options = value as Partial<RxNormSearchOptions>;
    if (options.enabled !== true || typeof options.url !== 'string' || typeof options.release !== 'string' ||
        !/^\d{4}-\d{2}-\d{2}$/.test(options.release) || options.release.startsWith('0000-') ||
        !Number.isFinite(Date.parse(options.release)) || new Date(options.release).toISOString().slice(0, 10) !== options.release) return undefined;
    try {
        const url = new URL(options.url);
        if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost'].includes(url.hostname) ||
            url.username || url.password || url.search || url.hash || url.pathname !== '/') return undefined;
        return { enabled: true, url: url.origin, release: options.release, defaultProducts: options.defaultProducts };
    } catch { return undefined; }
}

function verifiedProduct(
    row: Record<string, unknown>, id: ProductId, display: unknown, release: string, preference?: Preference
): RxNormProduct | undefined {
    if (typeof display !== 'string' || !display.trim() || display.length > 2000 || unsafeText.test(display) ||
        !validNames(row.ingredientNames)) return undefined;
    const ingredients = row.ingredientNames.map(normalize);
    if (preference?.substances.some(name => !ingredients.includes(name))) return undefined;
    const routes = row.routes;
    const strength = row.strength;
    const hasRoutes = Array.isArray(routes) && routes.every(r => typeof r === 'string' && !unsafeText.test(r));
    if (!preference && !hasRoutes) return undefined;
    if (strength != null && (typeof strength !== 'string' || unsafeText.test(strength))) return undefined;
    return { name: preference?.name ?? row.ingredientNames.join(' + '), rxcui: id.rxcui, din: id.din,
        display, release, ingredientNames: row.ingredientNames, presentation: hasRoutes ? { routes, strength: strength ?? undefined } : undefined };
}

type LookupResult = { product: RxNormProduct } | 'not-found' | 'ambiguous' | 'unsupported';

export class CatalogServiceError extends Error {}

function httpFailure(url: URL, status: number, code: unknown): CatalogServiceError {
    const service = `Scala product service at ${url.origin}`;
    if (code === 'RXNORM_RELEASE_UNAVAILABLE') {
        return new CatalogServiceError(`The ${service} has no ready RxNorm release ${url.searchParams.get('release')}. Check the configured release and catalog import.`);
    }
    if (code === 'DPD_UNAVAILABLE' || code === 'PRODUCT_INDEX_UNAVAILABLE') {
        return new CatalogServiceError(`The ${service} is missing a required catalog. Rerun bootstrap to check the RxNorm and Canadian DPD imports.`);
    }
    if (code === 'MONOGRAPH_BUSY') return new CatalogServiceError(`The ${service} is busy loading monographs. Retry shortly.`);
    if (status === 404 || status === 405 || (code === 'INVALID_DEFAULT_QUERY' && url.searchParams.has('strength'))) {
        return new CatalogServiceError(`The ${service} does not support this editor request. Restart the product service from the matching Scala checkout.`);
    }
    if (status === 503) return new CatalogServiceError(`The ${service} returned HTTP 503. Check PostgreSQL and the Scala service log.`);
    return new CatalogServiceError(`The ${service} returned HTTP ${status}. Check the Scala service log.`);
}

/** The service decides the presentation. Only confirmed identities and explicit catalog outcomes are cached. */
export class RxNormProductSearch {
    private readonly cache = new Map<string, { expires: number; result: LookupResult }>();
    constructor(
        private readonly fetcher: typeof fetch = globalThis.fetch,
        private readonly debounceMs = 200,
        private readonly timeoutMs = 5000
    ) {}

    clear(): void { this.cache.clear(); }

    private async request(url: URL, signal: AbortSignal, method: 'GET' | 'POST'): Promise<Record<string, unknown> | undefined> {
        const response = await this.fetcher(url, { method, signal, redirect: 'error', headers: { Accept: 'application/json', 'X-Aurora-Client': 'vscode' } });
        signal.throwIfAborted();
        const raw = await response.text();
        signal.throwIfAborted();
        let payload: unknown;
        if (raw.length <= 1_000_000) {
            try { payload = JSON.parse(raw); } catch { /* Some HTTP errors return text. */ }
        }
        if (!response.ok) {
            const code = isRecord(payload) ? payload.code : undefined;
            if (response.status === 404 && code === 'RXNORM_PRODUCT_UNKNOWN') return;
            throw httpFailure(url, response.status, code);
        }
        if (!isRecord(payload)) throw new CatalogServiceError(`Invalid response from the Scala product service at ${url.origin}. Check the configured service URL.`);
        return payload;
    }

    private async lookup(target: ProductLookupTarget, options: RxNormSearchOptions, signal: AbortSignal, confirmRxcui?: string): Promise<LookupResult | undefined> {
        const url = new URL(target.kind === 'catalog' ? '/default-product' : '/canadian-products', options.url);
        url.searchParams.set('release', options.release);
        url.searchParams.set(target.kind === 'catalog' ? 'q' : 'rxcui', target.kind === 'catalog' ? target.query : target.rxcui);
        if (target.kind === 'catalog' && target.strength) url.searchParams.set('strength', target.strength);
        if (confirmRxcui) url.searchParams.set('rxcui', confirmRxcui);
        const payload = await this.request(url, signal, confirmRxcui ? 'POST' : 'GET');
        if (!payload) return;
        if (typeof payload.release !== 'string') throw new CatalogServiceError(`Invalid catalog response from the Scala product service at ${url.origin}. Check the configured service URL.`);
        if (payload.release !== options.release) return;
        let product: RxNormProduct | undefined;
        if (target.kind === 'configured') {
            if (payload.rxcui !== target.rxcui || !Array.isArray(payload.items)) return;
            const rows = payload.items.filter(row => isRecord(row) && row.din === target.din);
            if (rows.length !== 1) return;
            product = verifiedProduct(rows[0], target, payload.rxnormDisplay, options.release, target);
            if (product) {
                product.selectionReason = 'Workspace product preference.';
                product.lookupMode = 'configured';
            }
        } else {
            if (payload.query !== target.query) return;
            const status = payload.status;
            if (status === 'not-found' || status === 'ambiguous' || status === 'unsupported') {
                return payload.item == null ? status : undefined;
            }
            const row = payload.item;
            if (status !== 'selected' || typeof payload.regimenVerified !== 'boolean') {
                throw new CatalogServiceError(`The Scala product service at ${url.origin} returned an incompatible catalog response. Restart it from the matching Scala checkout.`);
            }
            if (!isRecord(row) || !validId(row) || (confirmRxcui && row.rxcui !== confirmRxcui) ||
                (target.strength && !matchesRequestedStrength(target.strength, row.strength))) return;
            product = verifiedProduct(row, row, row.display, options.release);
            if (product) {
                product.lookupMode = 'catalog';
                product.regimenVerified = payload.regimenVerified;
            }
            if (product && typeof payload.reason === 'string' && payload.reason.trim() && payload.reason.length <= 1000 && !unsafeText.test(payload.reason)) {
                product.selectionReason = payload.reason;
            }
        }
        return product && { product };
    }

    async search(query: string, options: RxNormSearchOptions, token?: CancellationToken, emptyHeader?: string,
        commit = false, expectedRxcui?: string, reportServiceErrors = false): Promise<RxNormProduct | undefined> {
        const target = productLookupTarget(query, options.defaultProducts, emptyHeader);
        if (!searchOptions(options) || !target || token?.isCancellationRequested) return;
        const key = JSON.stringify([options.url, options.release, target.kind === 'configured'
            ? ['configured', target.name, target.rxcui, target.din, target.substances] : target]);
        const cached = this.cache.get(key);
        let result = cached && cached.expires > Date.now() ? cached.result : undefined;
        const controller = new AbortController();
        const signal = controller.signal;
        const subscription = token?.onCancellationRequested(() => controller.abort());
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
            if (!result) {
                await new Promise<void>(resolve => {
                    const finish = () => { clearTimeout(timer); signal.removeEventListener('abort', finish); resolve(); };
                    const timer = setTimeout(finish, this.debounceMs);
                    signal.addEventListener('abort', finish, { once: true });
                    if (signal.aborted) finish();
                });
                if (signal.aborted) return;
                timeout = setTimeout(() => controller.abort(), this.timeoutMs);
                result = await this.lookup(target, options, signal);
                if (!signal.aborted && result === 'not-found' && target.kind === 'catalog' && target.fallback) {
                    result = await this.lookup({ kind: 'configured', query: target.query, ...target.fallback }, options, signal);
                }
                if (signal.aborted || !result) return;
                if (this.cache.size >= 100) this.cache.delete(this.cache.keys().next().value!);
                this.cache.set(key, { expires: Date.now() + 60_000, result });
            }
            if (typeof result !== 'object' || (expectedRxcui !== undefined && result.product.rxcui !== expectedRxcui)) return;
            if (commit && result.product.lookupMode === 'catalog') {
                // GET identifies a unique RxCUI. Only a confirmed lookup can choose its final Canadian DIN.
                clearTimeout(timeout);
                timeout = setTimeout(() => controller.abort(), 120_000);
                result = await this.lookup(target, options, signal, result.product.rxcui);
                if (signal.aborted || !result || typeof result !== 'object') return;
            }
            return { ...result.product, lookupQuery: target.query };
        } catch (error) {
            if (!reportServiceErrors || token?.isCancellationRequested) return;
            if (error instanceof CatalogServiceError) throw error;
            if (signal.aborted) throw new CatalogServiceError(`The Scala product service at ${options.url} timed out. Check the service log and retry.`);
            throw new CatalogServiceError(`Cannot reach the Scala product service at ${options.url}. Start PostgreSQL and the product service, then retry.`);
        } finally { if (timeout) clearTimeout(timeout); subscription?.dispose(); }
    }
}
