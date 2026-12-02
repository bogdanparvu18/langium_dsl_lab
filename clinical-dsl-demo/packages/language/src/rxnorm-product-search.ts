import type { CancellationToken } from 'vscode-languageserver';

export interface RxNormSearchOptions { enabled: boolean; url: string; release: string; defaultProducts?: unknown }
type ProductId = { rxcui: string; din: string };
interface ProductPreference extends ProductId { substances?: string[]; default?: boolean }
interface Presentation { routes: string[]; strength?: string }
export interface RxNormProduct extends ProductId {
    name: string; display: string; release: string; ingredientNames: string[]; presentation?: Presentation
}

const bundledProducts = {
    Tylenol: { rxcui: '209459', din: '00559407', substances: ['acetaminophen'], default: true },
    aspirin: { rxcui: '198471', din: '02150336', substances: ['aspirin'] }
};

const normalize = (text: string) => text.normalize('NFKC').trim().toLowerCase();

function validNames(value: unknown): value is string[] {
    return Array.isArray(value) && value.length > 0 && value.every(name =>
        typeof name === 'string' && name.trim().length > 0 && name.length <= 200 && !/[\u0000-\u001f\u007f\u2028\u2029]/.test(name));
}

function validPreference(value: unknown): value is ProductPreference {
    if (!value || typeof value !== 'object') return false;
    const id = value as Partial<ProductPreference>;
    return typeof id.rxcui === 'string' && /^[1-9][0-9]{0,19}$/.test(id.rxcui) &&
        typeof id.din === 'string' && /^[0-9]{8}$/.test(id.din) &&
        (id.default === undefined || typeof id.default === 'boolean') &&
        (id.substances === undefined || validNames(id.substances));
}

export function matchDefaultProduct(prefix: string, configured?: unknown) {
    return matchDefaultProductAt(prefix, configured);
}

/** At an empty colon, a recognized medication header takes precedence over the generic workspace default. */
export function matchDefaultProductAt(prefix: string, configured: unknown = bundledProducts, emptyHeader?: string) {
    if (!configured || typeof configured !== 'object' || Array.isArray(configured)) return undefined;
    const query = normalize(prefix);
    if ((query && query.length < 2) || query.length > 100) return undefined;
    const options = Object.entries(configured).flatMap(([name, id]) =>
        name.trim() && name.length <= 100 && !/[\u0000-\u001f]/.test(name) && validPreference(id)
            ? [{ name, key: normalize(name), rxcui: id.rxcui, din: id.din, preferred: id.default === true,
                substances: (id.substances ?? []).map(normalize) }] : []);
    const lookup = query || normalize(emptyHeader ?? '');
    if (lookup.length >= 2) {
        const exact = options.filter(option => option.key === lookup || option.substances.includes(lookup));
        const matches = exact.length ? exact : options.filter(option =>
            option.key.startsWith(lookup) || option.substances.some(name => name.startsWith(lookup)));
        if (query || matches.length) return matches.length === 1 ? matches[0] : undefined;
    }
    if (options.length === 1) return options[0];
    const preferred = options.filter(option => option.preferred);
    return preferred.length === 1 ? preferred[0] : undefined;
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

/** Cache only recently verified exact defaults within a single catalog release. */
export class RxNormProductSearch {
    private readonly cache = new Map<string, { expires: number; display: string; ingredientNames: string[]; presentation?: Presentation }>();
    constructor(
        private readonly fetcher: typeof fetch = globalThis.fetch,
        private readonly debounceMs = 200,
        private readonly timeoutMs = 2000
    ) {}

    clear(): void { this.cache.clear(); }

    async search(query: string, options: RxNormSearchOptions, token?: CancellationToken, emptyHeader?: string): Promise<RxNormProduct | undefined> {
        const selected = matchDefaultProductAt(query, options.defaultProducts, emptyHeader);
        if (!searchOptions(options) || !selected || token?.isCancellationRequested) return;
        const { name, rxcui, din } = selected;
        const identity = { name, rxcui, din, release: options.release };
        const key = JSON.stringify([options.url, options.release, rxcui, din, selected.substances]);
        const cached = this.cache.get(key);
        if (cached && cached.expires > Date.now()) return { ...identity, display: cached.display, ingredientNames: cached.ingredientNames, presentation: cached.presentation };
        this.cache.delete(key);
        const controller = new AbortController();
        const subscription = token?.onCancellationRequested(() => controller.abort());
        let timeout: ReturnType<typeof setTimeout> | undefined;
        try {
            await new Promise<void>(resolve => {
                const finish = () => { clearTimeout(timer); controller.signal.removeEventListener('abort', finish); resolve(); };
                const timer = setTimeout(finish, this.debounceMs);
                controller.signal.addEventListener('abort', finish, { once: true });
                if (controller.signal.aborted) finish();
            });
            if (controller.signal.aborted) return;
            timeout = setTimeout(() => controller.abort(), this.timeoutMs);
            const url = new URL('/canadian-products', options.url);
            url.searchParams.set('release', options.release);
            url.searchParams.set('rxcui', rxcui);
            const response = await this.fetcher(url, { signal: controller.signal, redirect: 'error', headers: { Accept: 'application/json', 'X-Aurora-Client': 'vscode' } });
            if (!response.ok || controller.signal.aborted) return;
            const raw = await response.text();
            if (raw.length > 1_000_000 || controller.signal.aborted) return;
            const payload = JSON.parse(raw);
            if (payload?.release !== options.release || payload.rxcui !== rxcui || !Array.isArray(payload.items) ||
                typeof payload.rxnormDisplay !== 'string' || !payload.rxnormDisplay.trim() || payload.rxnormDisplay.length > 2000 ||
                /[\u0000-\u001f\u007f\u2028\u2029]/.test(payload.rxnormDisplay)) return;
            const eligible = payload.items.filter((p: { din?: string } | null) => p?.din === din);
            if (eligible.length !== 1 || !validNames(eligible[0].ingredientNames)) return;
            const ingredientNames: string[] = eligible[0].ingredientNames;
            const verified = ingredientNames.map(normalize);
            if (selected.substances.some(name => !verified.includes(name))) return;
            const display = payload.rxnormDisplay as string;
            const { routes, strength } = eligible[0];
            const presentation: Presentation | undefined = Array.isArray(routes) && routes.every((r: unknown) => typeof r === 'string') &&
                (strength === undefined || typeof strength === 'string') ? { routes, strength } : undefined;
            if (this.cache.size >= 100) this.cache.delete(this.cache.keys().next().value!);
            this.cache.set(key, { expires: Date.now() + 60_000, display, ingredientNames, presentation });
            return { ...identity, display, ingredientNames, presentation };
        } catch { return; }
        finally { if (timeout) clearTimeout(timeout); subscription?.dispose(); }
    }
}
