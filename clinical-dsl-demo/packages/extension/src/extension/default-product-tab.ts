import * as vscode from 'vscode';
import { matchesRequestedStrength, productLookupTarget, searchOptions, type ProductLookupTarget } from 'clinical-dsl-language';
import type { CompletionItem } from 'vscode-languageclient/node';
import { productTargetAt } from './context-help.js';

const contextKey = 'clinicalDsl.canApplyDefaultProduct';
const afterAcceptance = 'clinical-dsl.monograph.afterAcceptance';

type Request = { textDocument: { uri: string }; position: { line: number; character: number }; version: number; commit?: boolean; expectedRxcui?: string };
export type ProductLookup = (request: Request, token?: vscode.CancellationToken) => Promise<CompletionItem | null>;

type Target = ProductLookupTarget & { release: string; url: string };
type BoundProduct = { uri: string; alias: string; rxcui: string; display: string; release: string; din: string };
type CursorTarget = { prefix: string; header?: string; empty: boolean };
const lastTarget = new WeakMap<vscode.TextDocument, { version: number; offset: number; value?: CursorTarget }>();

function cursorTarget(doc: vscode.TextDocument, position: vscode.Position): CursorTarget | undefined {
    const offset = doc.offsetAt(position);
    const previous = lastTarget.get(doc);
    if (previous?.version === doc.version && previous.offset === offset) return previous.value;
    const text = doc.getText();
    const at = productTargetAt(text, offset);
    const quoted = at?.kind === 'product' || at?.kind === 'rxcui';
    const value = at && { prefix: text.slice(at.start + (quoted ? 1 : 0), offset),
        header: at.kind === 'empty' ? at.medication.name : undefined, empty: at.kind === 'empty' };
    lastTarget.set(doc, { offset, version: doc.version, value });
    return value;
}

/** Limit catalog lookups to a Medication target or a standalone word in the DSL. */
function target(editor: vscode.TextEditor | undefined, typedPrefixOnly = false): Target | undefined {
    if (!editor || editor.document.languageId !== 'clinical-dsl' || !vscode.workspace.isTrusted ||
        editor.selections.length !== 1 || !editor.selection.isEmpty) return;
    const doc = editor.document;
    const config = vscode.workspace.getConfiguration('clinicalDsl.rxnorm', doc.uri);
    if (!config.get('searchEnabled', true)) return;
    const defaults = config.get('defaultProducts');
    const position = editor.selection.active;
    const left = doc.lineAt(position.line).text.slice(0, position.character);
    // Cursor movement on ordinary fields should not need a complete document parse.
    const lastWord = /[a-zA-Z_][\w-]*$/.exec(left)?.[0];
    if (!/:\s*$/.test(left) && !(lastWord && (lastWord.length >= 2 || lastWord.toLowerCase() === 'g')) &&
        !/\b(?:product|rxcui)\s+["'][^"']*$/i.test(left)) return;
    const at = cursorTarget(doc, position);
    if (!at || (!at.prefix && !at.empty) || (typedPrefixOnly && at.prefix.trim().length < 2)) return;
    const product = productLookupTarget(at.prefix, defaults, at.header);
    const options = searchOptions({ enabled: true, release: config.get('release', '2026-10-05'),
        url: config.get('searchUrl', 'http://127.0.0.1:8765') });
    return product && options ? { ...product, release: options.release, url: options.url } : undefined;
}

export function previewTarget(editor: vscode.TextEditor | undefined): Target | undefined {
    return target(editor, true);
}

/** Both preview and acceptance require the server's verified identity for this exact query. */
export function verifiedCompletion(item: CompletionItem | null, selected: Target, uri: string): BoundProduct | undefined {
    const acceptance = item?.command?.arguments?.[0];
    if (item?.command?.command !== afterAcceptance || !item.textEdit || !('range' in item.textEdit) ||
        item.data?.lookupQuery !== selected.query || acceptance?.uri !== uri || acceptance.release !== selected.release ||
        typeof acceptance.alias !== 'string' || !acceptance.alias || typeof acceptance.display !== 'string' || !acceptance.display ||
        typeof acceptance.rxcui !== 'string' || !/^[1-9]\d{0,19}$/.test(acceptance.rxcui) ||
        typeof acceptance.din !== 'string' || !/^\d{8}$/.test(acceptance.din)) return;
    if (selected.kind === 'configured' && (acceptance.rxcui !== selected.rxcui || acceptance.din !== selected.din)) return;
    if (selected.kind === 'catalog' && selected.strength &&
        !matchesRequestedStrength(selected.strength, item.data?.presentation?.strength)) return;
    return acceptance;
}

export function registerDefaultProductTab(context: vscode.ExtensionContext, lookup: ProductLookup,
    beforeApply: () => void = () => {}): ProductLookup {
    let eligible = false;
    let applying: string | undefined;
    let rejected: string | undefined;
    let observed: { key: string; rxcui: string; din?: string } | undefined;
    let pending: { key: string; targetKey: string; result: Promise<CompletionItem | null>; cancellation: vscode.CancellationTokenSource } | undefined;
    function cancelPending() { pending?.cancellation.cancel(); pending = undefined; }
    let timer: ReturnType<typeof setTimeout> | undefined;
    function at(editor: vscode.TextEditor | undefined) {
        const selected = target(editor);
        if (!editor || !selected) return;
        const doc = editor.document;
        const { line, character } = editor.selection.active;
        const request = { textDocument: { uri: doc.uri.toString() }, version: doc.version, position: { line, character } };
        return { selected, request, key: JSON.stringify([request, selected]) };
    }
    function setEligible(value: boolean) {
        if (value === eligible) return;
        eligible = value;
        void vscode.commands.executeCommand('setContext', contextKey, value);
    }
    // An immediate Tab and the debounced preview must not supersede each other's language-server request.
    // Re-verify on a later Tab: a different document may now contain a reference that blocks renaming.
    const shared: ProductLookup = async request => {
        const editor = vscode.window.activeTextEditor;
        const state = at(editor);
        if (!state || state.request.textDocument.uri !== request.textDocument.uri || state.request.version !== request.version ||
            state.request.position.line !== request.position.line || state.request.position.character !== request.position.character) return null;
        const commit = request.commit === true;
        const expectedRxcui = request.expectedRxcui ?? (observed?.key === state.key ? observed.rxcui : undefined);
        const key = state.key + '/' + commit + '/' + (expectedRxcui ?? '');
        if (pending?.key === key) return pending.result;
        cancelPending();
        const cancellation = new vscode.CancellationTokenSource();
        const expected = observed?.key === state.key ? observed : undefined;
        const result = lookup({ ...request, ...(expectedRxcui ? { expectedRxcui } : {}) }, cancellation.token).then(item => {
            const identity = item && verifiedCompletion(item, state.selected, request.textDocument.uri);
            if (identity && expected && (expected.rxcui !== identity.rxcui || (expected.din && expected.din !== identity.din))) {
                throw Object.assign(new Error('The catalog identity changed.'), { data: { reason: 'changedPreviewIdentity' } });
            }
            return item;
        });
        const active = { key, result, targetKey: state.key, cancellation };
        pending = active;
        try {
            const item = await result;
            if (pending === active && state.selected.kind === 'catalog' && at(vscode.window.activeTextEditor)?.key === state.key) {
                const identity = verifiedCompletion(item, state.selected, request.textDocument.uri);
                rejected = identity ? undefined : state.key;
                observed = identity ? { key: state.key, rxcui: identity.rxcui,
                    din: commit || item?.data?.regimenVerified === true ? identity.din : undefined } : undefined;
                setEligible(!rejected);
            }
            return item;
        } finally {
            if (pending === active) pending = undefined;
            cancellation.dispose();
        }
    };
    function refresh() {
        clearTimeout(timer);
        const editor = vscode.window.activeTextEditor;
        const state = at(editor);
        if (!state || rejected !== state.key) rejected = undefined;
        if (observed?.key !== state?.key) observed = undefined;
        if (pending && pending.targetKey !== state?.key) cancelPending();
        setEligible(!!state && !rejected);
        // With ghost text disabled there is no preview to release Tab after a catalog miss.
        if (state?.selected.kind === 'catalog' && !rejected && editor &&
            !vscode.workspace.getConfiguration('editor', editor.document).get('inlineSuggest.enabled', true)) {
            timer = setTimeout(() => { void shared({ ...state.request, commit: false }).catch(() => {}); }, 200);
        }
    }
    context.subscriptions.push(
        vscode.window.onDidChangeActiveTextEditor(refresh),
        vscode.window.onDidChangeTextEditorSelection(refresh),
        vscode.workspace.onDidChangeTextDocument(refresh),
        vscode.workspace.onDidChangeConfiguration(() => { rejected = undefined; observed = undefined; cancelPending(); refresh(); }),
        vscode.commands.registerCommand('clinical-dsl.product.applyDefault', async () => {
            const editor = vscode.window.activeTextEditor;
            const state = at(editor);
            if (!editor || !state || rejected === state.key) {
                await vscode.commands.executeCommand('tab');
                return;
            }
            if (applying === state.key) return;
            applying = state.key;
            beforeApply();
            const current = () => vscode.window.activeTextEditor === editor && !editor.document.isClosed &&
                at(editor)?.key === state.key;
            try {
                const item = await shared({ ...state.request, commit: true });
                if (!current()) return;
                const acceptance = verifiedCompletion(item, state.selected, state.request.textDocument.uri);
                if (!acceptance || !item?.textEdit || !('range' in item.textEdit)) {
                    if (state.selected.kind === 'catalog') await vscode.commands.executeCommand('tab');
                    else void vscode.window.showWarningMessage('The configured default product could not be verified. Check the local Scala service, RxNorm release and DIN.');
                    return;
                }
                const edits = [item.textEdit, ...(item.additionalTextEdits ?? [])];
                const applied = await editor.edit(builder => {
                    for (const { range, newText } of edits) {
                        builder.replace(new vscode.Range(range.start.line, range.start.character, range.end.line, range.end.character), newText);
                    }
                });
                if (applied && vscode.window.activeTextEditor === editor) {
                    await vscode.commands.executeCommand(afterAcceptance, acceptance);
                }
            } catch (error) {
                if (!current()) return;
                const reason = (error as { data?: { reason?: string } } | null)?.data?.reason;
                if (reason === 'catalogServiceFailure') {
                    void vscode.window.showWarningMessage((error as Error).message);
                    if (state.selected.kind === 'catalog') await vscode.commands.executeCommand('tab');
                } else if (reason === 'changedPreviewIdentity') {
                    observed = undefined;
                    void vscode.window.showWarningMessage('The catalog product changed. Type the prefix again to review the current suggestion.');
                } else if (reason === 'externalMedicationReferences') {
                    void vscode.window.showWarningMessage('Another file prescribes this Medication. Rename it across the workspace before applying a different substance.');
                } else if (state.selected.kind === 'catalog') {
                    await vscode.commands.executeCommand('tab');
                } else void vscode.window.showWarningMessage('Unable to apply the default product. Check the local language and Scala services.');
            } finally {
                if (applying === state.key) applying = undefined;
            }
        }),
        { dispose: () => { clearTimeout(timer); cancelPending(); setEligible(false); } }
    );
    refresh();
    return shared;
}
