import * as vscode from 'vscode';
import { createHash } from 'node:crypto';
import { isPassage, updatePassage } from './monograph-passage.js';
import { searchOptions, type MonographSource } from 'clinical-dsl-language';
import { bindingAt, confirmedSourceEdits, regimenEdits, sourceRoute, sourceStrength, validDraftDose, validDraftFrequency } from './regimen-edits.js';

interface Acceptance {
    uri: string;
    alias: string;
    rxcui: string;
    display: string;
    release: string;
    din?: string;
}

interface CanadianProduct {
    din: string;
    brandName: string;
    ingredients: string[];
    forms: string[];
    routes: string[];
    strength?: string;
}

interface RegimenSuggestion {
    dose: string;
    frequency: string;
    page: number;
    context: string;
    evidence: string;
}

export function regimenSuggestion(value: unknown): value is RegimenSuggestion {
    if (!record(value)) return false;
    return typeof value.dose === 'string' && validDraftDose(value.dose) &&
        typeof value.frequency === 'string' && validDraftFrequency(value.frequency) &&
        isPassage(value) &&
        typeof value.evidence === 'string' && !!value.evidence.trim();
}

async function fillRegimen(editor: vscode.TextEditor, binding: NonNullable<ReturnType<typeof bindingAt>> & { release: string },
    version: number, draft: RegimenSuggestion | undefined, product: CanadianProduct, reference?: MonographSource
): Promise<{ applied?: RegimenSuggestion, note?: string }> {
    const document = editor.document;
    const changed = document.version !== version;
    const text = document.getText();
    const edits = reference ? confirmedSourceEdits(text, binding, reference, changed ? binding.selection : undefined) : [];
    if (!edits) return { note: 'The selected Medication changed during lookup.' };

    let applied: RegimenSuggestion | undefined;
    let note: string | undefined;
    if (changed) {
        note = 'The document changed during lookup. Your entries were preserved.';
    } else {
        const defaults = binding.din ? product : undefined;
        const fields = regimenEdits(text, binding, draft?.dose, draft?.frequency, product.routes, defaults);
        if (fields?.length) {
            edits.push(...fields);
            if (fields[0].addedRegimen) applied = draft;
        }
        if (!fields) note = 'The monograph pair could not be added alongside the existing Medication fields.';
        else if (!draft && (reference || defaults)) note = 'No unambiguous dose and frequency could be extracted for this presentation.';
        else if (!fields.length && draft) note = 'The existing dose and frequency were kept. Review them for the selected product.';
        if (defaults) {
            const missing = [!sourceRoute(product.routes) && 'route', !sourceStrength(product.strength) && 'strength'].filter(Boolean);
            if (missing.length) note = [note, 'No supported catalog default for ' + missing.join(' or ') + '.'].filter(Boolean).join(' ');
        }
    }
    // Persist the reference even on a manually completed order. The reference and
    // editable fields are one editor transaction, including on first use.
    if (edits.length && !await editor.edit(builder => {
        for (const edit of edits) {
            builder.replace(new vscode.Range(document.positionAt(edit.start), document.positionAt(edit.end)), edit.text);
        }
    })) return { note: 'The editor could not record this monograph. Reopen it to confirm the source for validation.' };
    return { applied, note };
}

function candidate(value: unknown): value is CanadianProduct {
    if (!value || typeof value !== 'object') return false;
    const item = value as Partial<CanadianProduct>;
    return typeof item.din === 'string' && /^\d{8}$/.test(item.din) &&
        (item.strength === undefined || typeof item.strength === 'string') &&
        typeof item.brandName === 'string' && item.brandName.trim().length > 0 &&
        [item.ingredients, item.forms, item.routes].every(list =>
            Array.isArray(list) && list.every(text => typeof text === 'string'));
}

export function signedPdfUrl(origin: string, path: unknown, digest: unknown, selection: URLSearchParams): URL {
    if (typeof path !== 'string' || !path.startsWith('/monograph.pdf?') ||
        typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid cached PDF link.');
    const pdf = new URL(path, origin);
    const query = pdf.searchParams;
    if (pdf.origin !== origin || pdf.pathname !== '/monograph.pdf' || pdf.hash || query.size !== 5 ||
        query.get('sha256') !== digest || !/^[a-f0-9]{64}$/.test(query.get('token') ?? '') ||
        [...selection].some(([key, value]) => query.get(key) !== value)) throw new Error('Invalid cached PDF link.');
    return pdf;
}

function record(value: unknown): value is Record<string, unknown> {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

async function json(url: URL, method: 'GET' | 'POST', signal: AbortSignal): Promise<Record<string, unknown>> {
    const response = await fetch(url, { method, signal, redirect: 'error',
        headers: { Accept: 'application/json', 'X-Aurora-Client': 'vscode' } });
    if (!response.ok) {
        const body = await response.json().catch(() => ({}));
        const detail = record(body) && typeof body.message === 'string' ? body.message.slice(0, 350) : response.statusText;
        throw new Error(`Scala service returned HTTP ${response.status}: ${detail}`);
    }
    const body = await response.json();
    if (!record(body)) throw new Error('Invalid Scala service response.');
    return body;
}

/** This command runs after native completion applies its edits, or explicitly from the palette. */
export function registerMonographs(context: vscode.ExtensionContext, onPassageChanged?: () => void): void {
    let previous: vscode.CancellationTokenSource | undefined;

    async function open(expected?: Acceptance): Promise<void> {
        previous?.cancel();
        const editor = vscode.window.activeTextEditor;
        if (!editor || editor.document.languageId !== 'clinical-dsl' || !vscode.workspace.isTrusted) return;
        const document = editor.document;
        const uri = document.uri.toString();
        const config = vscode.workspace.getConfiguration('clinicalDsl.rxnorm', document.uri);
        const options = searchOptions({ enabled: true, url: config.get('searchUrl', 'http://127.0.0.1:8765'),
            release: config.get('release', '2026-10-05') });
        if (!options) {
            await vscode.window.showWarningMessage('Configure a local RxNorm search URL and release to open a monograph.');
            return;
        }
        if (expected && (expected.uri !== uri || expected.release !== options.release)) return;
        const bound = bindingAt(document.getText(), expected?.alias ?? document.offsetAt(editor.selection.active), options.release);
        if (!bound) {
            if (!expected) await vscode.window.showInformationMessage('Place the cursor in a Medication declaration with a selected RxNorm product from the configured release.');
            return;
        }
        if ((expected?.din && bound.din && expected.din !== bound.din) ||
            (bound.din && bound.selection.status === 'invalid')) return;
        const { alias, rxcui } = bound;
        if (expected && (rxcui !== expected.rxcui || bound.display !== expected.display)) return;
        const initialVersion = document.version;
        let version = initialVersion;
        const cancellation = new vscode.CancellationTokenSource();
        previous = cancellation;
        const current = () => {
            if (cancellation.token.isCancellationRequested || !vscode.workspace.isTrusted || document.isClosed || vscode.window.activeTextEditor !== editor) return false;
            if (document.version === version) return true;
            // The download can outlive edits to dose, frequency or a separate declaration.
            const updated = bindingAt(document.getText(), alias, options.release);
            if (updated?.rxcui !== rxcui || updated.display !== bound.display || updated.din !== bound.din) return false;
            version = document.version;
            return true;
        };
        const subscriptions = [
            vscode.window.onDidChangeActiveTextEditor(active => { if (editor !== active) cancellation.cancel(); }),
            vscode.workspace.onDidChangeConfiguration(event => {
                if (event.affectsConfiguration('clinicalDsl.rxnorm', document.uri)) cancellation.cancel();
            })
        ];
        const abort = new AbortController();
        subscriptions.push(cancellation.token.onCancellationRequested(() => abort.abort()));
        const params = new URLSearchParams({ release: options.release, rxcui });
        try {
            const lookup = new URL('/canadian-products', options.url);
            lookup.search = params.toString();
            const result = await json(lookup, 'GET', AbortSignal.any([abort.signal, AbortSignal.timeout(10_000)]));
            if (!current()) return;
            const display = result.rxnormDisplay;
            if (result.release !== options.release || result.rxcui !== rxcui || typeof display !== 'string' ||
                !display || (bound.display !== undefined && bound.display !== display)) {
                throw new Error('The saved product name or RxNorm release has changed. Select the product again.');
            }
            if (!Array.isArray(result.items) || !result.items.every(candidate)) throw new Error('Invalid Canadian catalog response.');
            const items: CanadianProduct[] = result.items;
            if (!items.length) {
                await vscode.window.showInformationMessage(`No matching Canadian product was found for ${display}.`);
                return;
            }
            const selectionKey = 'clinical-dsl.din.' + createHash('sha256').update(
                JSON.stringify([uri, alias, options.url, options.release, rxcui, display])).digest('hex');
            const saved = document.isUntitled ? undefined : context.workspaceState.get<string>(selectionKey);
            const pinned = bound.selection.status === 'selected' && bound.selection.source.release === options.release
                ? bound.selection.source : undefined;
            const remembered = items.find(item => item.din === (pinned?.din ?? saved));
            const defaultDin = bound.din ?? expected?.din;
            let choice = defaultDin ? items.find(item => item.din === defaultDin) :
                (expected || items.length === 1) ? remembered : undefined;
            if (defaultDin && (!choice || items.filter(item => item.din === defaultDin).length !== 1)) {
                throw new Error(`The default DIN ${defaultDin} does not uniquely match this RxNorm product and release. Check the default product setting.`);
            }
            if (!choice) {
                const choices = items.map(item => ({
                    label: item.brandName,
                    description: 'DIN ' + item.din + (item === remembered ? ' (previously selected)' : ''),
                    detail: [...item.ingredients, ...item.forms, ...item.routes].join(' · '),
                    item
                }));
                const picked = await vscode.window.showQuickPick(choices, {
                    title: `Select the Canadian product for ${display}`, matchOnDescription: true, matchOnDetail: true
                }, cancellation.token);
                if (!picked || !current()) return;
                choice = picked.item;
            }
            params.set('din', choice.din);
            const resolve = new URL('/monograph', options.url);
            resolve.search = params.toString();
            let info: Record<string, unknown>;
            try {
                info = await json(resolve, 'POST', AbortSignal.any([abort.signal, AbortSignal.timeout(120_000)]));
            } catch (error) {
                if (bound.din && current()) {
                    await fillRegimen(editor, { ...bound, release: options.release }, initialVersion, undefined, choice);
                }
                throw error;
            }
            if (!current()) return;
            if (info.status === 'unavailable') {
                if (bound.din) {
                    await fillRegimen(editor, { ...bound, release: options.release }, initialVersion, undefined, choice);
                    if (!current()) return;
                }
                const retained = pinned ? ` The existing source for DIN ${pinned.din} was retained.` : '';
                await vscode.window.showInformationMessage(`Health Canada has no electronic monograph for ${choice.brandName} (DIN ${choice.din}).` + retained);
                return;
            }
            if (info.status !== 'available') throw new Error('Invalid monograph response.');
            const pdf = signedPdfUrl(options.url, info.pdfPath, info.sha256, params);
            const dosagePage = typeof info.dosagePage === 'number' && Number.isSafeInteger(info.dosagePage) && info.dosagePage > 0
                ? info.dosagePage : undefined;
            const reference = { rxcui, release: options.release, din: choice.din, sha256: pdf.searchParams.get('sha256')! };
            if (pinned?.din === reference.din && pinned.sha256 !== reference.sha256) {
                const update = 'Use revised monograph';
                const answer = await vscode.window.showInformationMessage(
                    `Health Canada has a different PDF revision for DIN ${choice.din}. Use this revision to validate ${alias}?`, update);
                if (answer !== update || !current()) return;
            }
            const suggestions = info.regimenSuggestions;
            const draft = Array.isArray(suggestions) && suggestions.length === 1 && regimenSuggestion(suggestions[0])
                ? suggestions[0] : undefined;
            const { applied, note } = await fillRegimen(editor, { ...bound, release: options.release }, initialVersion,
                draft, choice, reference);
            if (current() && await updatePassage(context.workspaceState, reference, draft)) onPassageChanged?.();
            if (!bound.din && !document.isUntitled && saved !== choice.din && current()) {
                await context.workspaceState.update(selectionKey, choice.din);
            }
            if (!current()) return;
            if (bound.din && expected) {
                // Product Details is the persistent view. Successful default insertion
                // never opens another selector or the browser.
                if (note) await vscode.window.showInformationMessage(note);
                return;
            }
            const revision = typeof info.revision === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(info.revision)
                ? `, revised ${info.revision}` : '';
            const product = `${choice.brandName} (DIN ${choice.din}${revision})`;
            const page = applied?.page ?? dosagePage;
            const button = page ? 'Open dosage section' : 'Open PDF';
            if (applied) {
                const evidenceAction = 'Read source passage';
                const message = `Editable dose and frequency for ${alias}: ${applied.dose}, ${applied.frequency}. ` +
                    `Health Canada monograph for ${product}, PDF p. ${page}. ${applied.context}. ${applied.evidence}`;
                const action = await vscode.window.showInformationMessage(message, button, evidenceAction);
                if (!current()) return;
                if (action === evidenceAction) {
                    const openPdf = await vscode.window.showInformationMessage(`Source passage for ${product}, PDF p. ${page}`,
                        { modal: true, detail: applied.context + '\n\n' + applied.evidence }, button);
                    if (openPdf !== button || !current()) return;
                } else if (action !== button) return;
            } else if (expected) {
                const action = await vscode.window.showInformationMessage(
                    `Health Canada monograph for ${product}.` + (note ? ' ' + note : ''), button);
                if (action !== button || !current()) return;
            }
            // openExternal forwards a remote loopback URL to the browser. The preview
            // token permits a rewritten Host for this exact cached document.
            if (page) pdf.hash = 'page=' + page;
            if (!await vscode.env.openExternal(vscode.Uri.parse(pdf.toString()))) throw new Error('Unable to open the cached PDF.');
        } catch (error) {
            if (current()) await vscode.window.showWarningMessage('Health Canada monograph: ' +
                (error instanceof Error ? error.message : String(error)) + ' Retry with Open Health Canada Product Monograph.');
        } finally {
            if (previous === cancellation) previous = undefined;
            subscriptions.forEach(subscription => subscription.dispose());
            cancellation.dispose();
        }
    }

    context.subscriptions.push(
        vscode.commands.registerCommand('clinical-dsl.monograph.afterAcceptance', (expected: Acceptance) =>
            expected && open(expected)),
        vscode.commands.registerCommand('clinical-dsl.monograph.open', () => open()),
        { dispose: () => previous?.cancel() }
    );
}
