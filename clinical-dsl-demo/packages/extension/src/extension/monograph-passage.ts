import type { Memento } from 'vscode';
import type { MonographSource } from 'clinical-dsl-language';

interface Passage { page: number; context: string }

/** Product Details renders source text as plain text. Keep the entry on a single line. */
export function isPassage(value: unknown): value is Passage {
    if (!value || typeof value !== 'object') return false;
    const { page, context } = value as Partial<Passage>;
    return typeof page === 'number' && Number.isSafeInteger(page) && page > 0 &&
        typeof context === 'string' && !!context.trim() && context.length <= 1000 &&
        !/[\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/u.test(context);
}

function key(source: MonographSource) {
    return ['clinical-dsl.passage', source.release, source.rxcui, source.din, source.sha256].join('.');
}

/** The public source coordinates are sufficient. No declarations or patient data enter the cache. */
export function savedPassage(state: Memento, source: MonographSource): Passage | undefined {
    const entry = state.get<unknown>(key(source));
    return isPassage(entry) ? entry : undefined;
}

/** Called only for a response matched to the exact RxCUI, DIN, release and PDF checksum. */
export async function updatePassage(state: Memento, source: MonographSource, passage: Passage | undefined) {
    const saved = savedPassage(state, source);
    if (saved?.page === passage?.page && saved?.context === passage?.context) return false;
    await state.update(key(source), passage ? { page: passage.page, context: passage.context } : undefined);
    return true;
}
