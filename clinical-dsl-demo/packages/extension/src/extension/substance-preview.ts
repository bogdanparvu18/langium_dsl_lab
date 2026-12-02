import * as vscode from 'vscode';
import { CstUtils } from 'langium';
import { readMonographSource, readProductReference, searchOptions } from 'clinical-dsl-language';
import type { CompletionItem } from 'vscode-languageclient/node';
import { parseClinicalDocument } from './context-help.js';
import { previewTarget, verifiedCompletion, type ProductLookup } from './default-product-tab.js';
import { regimenSuggestion, signedPdfUrl } from './monograph.js';
import { regimenEdits, sourceRoute, sourceStrength } from './regimen-edits.js';

type Draft = { dose: string; frequency: string; sha256: string; context: string; page: number };
type Presentation = { routes: string[]; strength?: string };

function presentation(data: unknown): Presentation | undefined {
    const item = (data as { presentation?: Partial<Presentation> } | null)?.presentation;
    if (item && Array.isArray(item.routes) && item.routes.every(route => typeof route === 'string') &&
        (item.strength === undefined || typeof item.strength === 'string')) return { routes: item.routes, strength: item.strength };
    return;
}

/** Apply the same LSP edits as Tab, on a private copy of the current version. */
function proposedText(doc: vscode.TextDocument, item: CompletionItem): string | undefined {
    if (!item.textEdit || !('range' in item.textEdit)) return;
    const edits = [item.textEdit, ...(item.additionalTextEdits ?? [])].map(({ range, newText }) => ({
        start: doc.offsetAt(new vscode.Position(range.start.line, range.start.character)),
        end: doc.offsetAt(new vscode.Position(range.end.line, range.end.character)),
        text: newText
    })).sort((a, b) => a.start - b.start || a.end - b.end);
    let text = doc.getText();
    for (const edit of edits.reverse()) text = text.slice(0, edit.start) + edit.text + text.slice(edit.end);
    return text;
}

async function sourceDraft(url: URL, method: 'GET' | 'POST', signal: AbortSignal): Promise<Draft | 'unavailable' | undefined> {
    const response = await fetch(url, { method, redirect: 'error',
        signal: AbortSignal.any([signal, AbortSignal.timeout(method === 'GET' ? 10_000 : 120_000)]),
        headers: { Accept: 'application/json', 'X-Aurora-Client': 'vscode' } });
    if (!response.ok) return;
    const info = await response.json() as Record<string, unknown> | null;
    if (info?.status === 'unavailable') return 'unavailable';
    if (info?.status !== 'available' || !Array.isArray(info.regimenSuggestions) ||
        info.regimenSuggestions.length !== 1 || typeof info.sha256 !== 'string') return;
    const pair = info.regimenSuggestions[0];
    if (!regimenSuggestion(pair)) return;
    signedPdfUrl(url.origin, info.pdfPath, info.sha256, url.searchParams);
    return { dose: pair.dose, frequency: pair.frequency, context: pair.context, page: pair.page, sha256: info.sha256 };
}

/** Display one read-only hint. Tab independently commits the product and verifies the current sources. */
export function registerSubstancePreview(context: vscode.ExtensionContext, lookup: ProductLookup): () => void {
    const style = vscode.window.createTextEditorDecorationType({ after: {
        color: new vscode.ThemeColor('editorGhostText.foreground'), margin: '0 0 0 1em', fontStyle: 'italic'
    } });
    const cache = new Map<string, { expires: number; draft?: Draft }>();
    let download: { key: string; controller: AbortController; result: Promise<Draft | 'unavailable' | undefined> } | undefined;
    let retire: ReturnType<typeof setTimeout> | undefined;
    function stopDownload() {
        clearTimeout(retire);
        download?.controller.abort();
        download = undefined;
    }
    let shown: vscode.TextEditor | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let pending: AbortController | undefined;
    function dismiss() {
        clearTimeout(timer);
        // Keep one in-flight transfer briefly so the next keystroke for the same product can reuse it.
        if (download) {
            clearTimeout(retire);
            retire = setTimeout(stopDownload, 2000);
        }
        pending?.abort();
        pending = undefined;
        shown?.setDecorations(style, []);
        shown = undefined;
    }

    function schedule() {
        dismiss();
        const editor = vscode.window.activeTextEditor;
        if (!editor || editor.document.languageId !== 'clinical-dsl' || !vscode.workspace.isTrusted ||
            editor.selections.length !== 1 || !editor.selection.isEmpty) return;
        const doc = editor.document;
        if (!vscode.workspace.getConfiguration('editor', doc).get('inlineSuggest.enabled', true)) return;
        const request = new AbortController();
        pending = request;
        const position = editor.selection.active;
        const uri = doc.uri.toString();
        const version = doc.version;
        const current = () => !request.signal.aborted && vscode.workspace.isTrusted && vscode.window.activeTextEditor === editor && !doc.isClosed &&
            doc.version === version && editor.selection.isEmpty && editor.selections.length === 1 && editor.selection.active.isEqual(position);

        const show = async () => {
            if (!current()) return;
            const selected = previewTarget(editor);
            if (!selected) return;
            const options = searchOptions({ enabled: true, url: selected.url, release: selected.release });
            if (!options) return;
            const params = { textDocument: { uri }, version, position: { line: position.line, character: position.character } };
            const initial = await lookup({ ...params, commit: false });
            const display = async (item: CompletionItem | null, confirmed: boolean): Promise<void> => {
                if (!current() || !item) return;
                const binding = verifiedCompletion(item, selected, uri);
                if (!binding) return;
                const text = proposedText(doc, item);
                if (text === undefined || text === doc.getText()) return;
                const med = parseClinicalDocument(text).medication.find(m => m.name === binding.alias);
                const cst = med?.$cstNode;
                if (!med || !cst) return;
                const reference = readProductReference(med);
                if (reference.status !== 'selected' || reference.product.rxcui !== binding.rxcui || reference.product.din !== binding.din ||
                    reference.product.release !== binding.release || reference.product.display !== binding.display) return;
                const tokens = CstUtils.flattenCst(cst).filter(node => !node.hidden).toArray();
                if (!tokens.length) return;
                const line = tokens.map((node, i) => (i && tokens[i - 1].end < node.offset ? ' ' : '') + node.text).join('');
                const details = presentation(item.data);
                const pin = readMonographSource(med);
                const start = new vscode.Position(position.line, Math.max(0, position.character - 1));
                const range = new vscode.Range(start, doc.lineAt(position.line).range.end);
                const decorate = (draft?: Draft) => {
                    if (!current()) return;
                    // A revised PDF must be confirmed at acceptance before replacing an existing source.
                    const allowed = pin.status !== 'invalid' && (!draft || pin.status !== 'selected' || pin.source.sha256 === draft.sha256);
                    const fields = allowed && details && regimenEdits(text, binding, draft?.dose, draft?.frequency, details.routes, details);
                    const appended = fields ? fields.map(edit => edit.text.trimEnd()).join('') : '';
                    const complete = draft && fields && details && (med.route || sourceRoute(details.routes)) &&
                        (med.productStrength || sourceStrength(details.strength));
                    const reason = item.data?.selectionReason;
                    const source = draft && fields && fields.some(edit => edit.addedRegimen)
                        ? `${draft.context} · Health Canada monograph, PDF p. ${draft.page}.` : undefined;
                    const hover = [source, typeof reason === 'string' && reason.trim()].filter(Boolean).join('\n');
                    const hoverMessage = hover ? new vscode.MarkdownString().appendText(hover) : undefined;
                    editor.setDecorations(style, [{ range, hoverMessage, renderOptions: {
                        after: { contentText: '→ ' + line + appended + (complete ? '' : ' …') + '  [Tab]' }
                    } }]);
                    shown = editor;
                };
                const url = new URL('/monograph-preview', options.url);
                url.search = new URLSearchParams({ release: binding.release, rxcui: binding.rxcui, din: binding.din }).toString();
                const key = url.href;
                if (download?.key !== key) stopDownload();
                else clearTimeout(retire);
                const dynamic = item.data?.lookupMode === 'catalog';
                if (dynamic && !confirmed && item.data?.regimenVerified !== true) {
                    // A cache-only match may change DIN within the same clinical product after inspecting the PDFs.
                    // Do not download or display a regimen for its provisional DIN.
                    decorate();
                    const final = await lookup({ ...params, commit: true, expectedRxcui: binding.rxcui }).catch(() => null);
                    if (!current()) return;
                    if (final?.command?.arguments?.[0]?.rxcui === binding.rxcui) await display(final, true);
                    else dismiss();
                    return;
                }
                const previous = cache.get(key);
                if (previous && previous.expires > Date.now()) {
                    decorate(previous.draft);
                    return;
                }
                decorate();
                const existing = download;
                let draft = existing ? await existing.result : await sourceDraft(url, 'GET', request.signal);
                if (!current()) return;
                if (draft === 'unavailable' && !existing && !dynamic) {
                    // The lookup already verified release, RxCUI and DIN. Only those identifiers leave the editor.
                    const resolve = new URL(url);
                    resolve.pathname = '/monograph';
                    const controller = new AbortController();
                    const transfer = { key, controller, result: sourceDraft(resolve, 'POST', controller.signal) };
                    download = transfer;
                    try {
                        draft = await transfer.result;
                    } finally {
                        if (download === transfer) download = undefined;
                    }
                }
                if (!current()) return;
                const verified = draft === 'unavailable' ? undefined : draft;
                if (cache.size >= 64) cache.delete(cache.keys().next().value!);
                cache.set(key, { draft: verified, expires: Date.now() + 30_000 });
                if (verified) decorate(verified);
            };
            await display(initial, false);
        };
        timer = setTimeout(() => { void show().catch(() => { /* Verification is optional while typing. */ }); }, 200);
    }

    context.subscriptions.push(
        vscode.window.onDidChangeActiveTextEditor(schedule),
        vscode.window.onDidChangeTextEditorSelection(e => { if (e.textEditor === vscode.window.activeTextEditor) schedule(); }),
        vscode.workspace.onDidChangeTextDocument(e => { if (e.document === vscode.window.activeTextEditor?.document) schedule(); }),
        vscode.workspace.onDidChangeConfiguration(e => {
            if (e.affectsConfiguration('clinicalDsl.rxnorm') || e.affectsConfiguration('editor.inlineSuggest.enabled')) {
                stopDownload(); cache.clear(); schedule();
            }
        }),
        { dispose: () => { dismiss(); stopDownload(); style.dispose(); cache.clear(); } }
    );
    schedule();
    return dismiss;
}
