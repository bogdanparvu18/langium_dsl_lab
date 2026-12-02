import * as vscode from 'vscode';
import { matchDefaultProduct, matchDefaultProductAt } from 'clinical-dsl-language';
import type { CompletionItem } from 'vscode-languageclient/node';
import { productTargetAt } from './context-help.js';

const contextKey = 'clinicalDsl.canApplyDefaultProduct';
const afterAcceptance = 'clinical-dsl.monograph.afterAcceptance';

type Request = { textDocument: { uri: string }; position: { line: number; character: number }; version: number };
type Lookup = (request: Request) => Promise<CompletionItem | null>;

/** Claim Tab only at an editable product target with exactly one configured default. */
function target(editor: vscode.TextEditor | undefined, typedPrefixOnly = false) {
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
    if (!/:\s*$/.test(left) && !(lastWord && matchDefaultProduct(lastWord, defaults)) &&
        !/\b(?:product|rxcui)\s+["'][^"']*$/i.test(left)) return;
    const text = doc.getText();
    const offset = doc.offsetAt(position);
    const at = productTargetAt(text, offset);
    if (!at) return;
    const quoted = at.kind === 'product' || at.kind === 'rxcui';
    const prefix = text.slice(at.start + (quoted ? 1 : 0), offset);
    if ((prefix.length === 0 && at.kind !== 'empty') || (typedPrefixOnly && prefix.trim().length < 2)) return;
    const product = matchDefaultProductAt(prefix, defaults, at.kind === 'empty' ? at.medication.name : undefined);
    if (product) return {
        ...product,
        release: config.get<string>('release', '2026-10-05'),
        url: config.get<string>('searchUrl', 'http://127.0.0.1:8765')
    };
    return undefined;
}

export function previewTarget(editor: vscode.TextEditor | undefined) {
    return target(editor, true);
}

export function registerDefaultProductTab(context: vscode.ExtensionContext, lookup: Lookup): void {
    let eligible = false;
    function refresh() {
        const next = !!target(vscode.window.activeTextEditor);
        if (eligible === next) return;
        eligible = next;
        void vscode.commands.executeCommand('setContext', contextKey, next);
    }
    context.subscriptions.push(
        vscode.window.onDidChangeActiveTextEditor(refresh),
        vscode.window.onDidChangeTextEditorSelection(refresh),
        vscode.workspace.onDidChangeTextDocument(refresh),
        vscode.workspace.onDidChangeConfiguration(refresh),
        vscode.commands.registerCommand('clinical-dsl.product.applyDefault', async () => {
            const editor = vscode.window.activeTextEditor;
            const current = target(editor);
            if (!editor || !current) {
                // Context keys are delivered asynchronously; preserve native Tab if the cursor just moved.
                await vscode.commands.executeCommand('tab');
                return;
            }
            const doc = editor.document;
            const uri = doc.uri.toString();
            const version = doc.version;
            const position = editor.selection.active;
            const unchanged = () => vscode.window.activeTextEditor === editor && !doc.isClosed && doc.version === version &&
                editor.selection.isEmpty && editor.selections.length === 1 && editor.selection.active.isEqual(position);
            try {
                const item = await lookup({ textDocument: { uri }, position: { line: position.line, character: position.character }, version });
                if (!unchanged()) return;
                const expected = target(editor);
                if (!expected || expected.rxcui !== current.rxcui || expected.din !== current.din ||
                    expected.name !== current.name || expected.release !== current.release || expected.url !== current.url ||
                    JSON.stringify(expected.substances) !== JSON.stringify(current.substances)) return;
                const acceptance = item?.command?.arguments?.[0];
                if (item?.command?.command !== afterAcceptance || !item.textEdit || !('range' in item.textEdit) ||
                    acceptance?.uri !== uri || acceptance.rxcui !== expected.rxcui || acceptance.din !== expected.din ||
                    acceptance.release !== expected.release) {
                    void vscode.window.showWarningMessage('The configured default product could not be verified. Check the local Scala service, RxNorm release and DIN.');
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
                if (!unchanged()) return;
                const reason = (error as { data?: { reason?: string } } | null)?.data?.reason;
                const message = reason === 'externalMedicationReferences'
                    ? 'Another file prescribes this Medication. Rename it across the workspace before applying a different substance.'
                    : 'Unable to apply the default product. Check the local language and Scala services.';
                void vscode.window.showWarningMessage(message);
            }
        }),
        { dispose: () => { void vscode.commands.executeCommand('setContext', contextKey, false); } }
    );
    refresh();
}
