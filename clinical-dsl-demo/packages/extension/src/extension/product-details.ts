import * as vscode from 'vscode';
import { CstUtils, GrammarUtils } from 'langium';
import { formatFrequency, readMonographSource, readProductReference, type Medication } from 'clinical-dsl-language';
import { savedPassage } from './monograph-passage.js';
import { parseClinicalDocument } from './context-help.js';

const command = 'clinical-dsl.product.details';

interface ProductTarget {
    uri: string;
    version: number;
    offset: number;
}

/** Read the bound identity and the current order values from the same saved declaration. */
function productDetails(medication: Medication, state: vscode.Memento): string | undefined {
    if (!medication.$cstNode) return;
    const binding = readProductReference(medication);
    if (binding.status === 'invalid') return;
    const selected = binding.status === 'selected' ? binding.product : undefined;
    if (!selected && ['productName', 'rxcui', 'rxnormRelease'].some(field =>
        GrammarUtils.findNodesForProperty(medication.$cstNode, field).length > 1)) return;

    const name = selected?.display ?? medication.productName;
    const rxcui = selected?.rxcui ?? medication.rxcui;
    if (!name?.trim() || !rxcui || !/^[1-9]\d{0,19}$/.test(rxcui)) return;
    const reference = readMonographSource(medication);
    const pdf = reference.status === 'selected' ? reference.source : undefined;
    const release = selected?.release ?? pdf?.release ?? medication.rxnormRelease;
    const din = selected?.din ?? pdf?.din;
    const lines = [name, `RxCUI: ${rxcui}`];
    if (din) lines.push(`Canadian DIN: ${din}`);
    if (release) lines.push(`RxNorm release: ${release}`);
    if (medication.productStrength) lines.push(`Strength in order: ${medication.productStrength}`);
    if (medication.doseForm) lines.push(`Dose form in order: ${medication.doseForm}`);
    if (medication.amount !== undefined && medication.unit) lines.push(`Dose in order: ${medication.amount} ${medication.unit}`);
    if (medication.route) lines.push(`Route in order: ${medication.route}`);
    if (medication.frequency) lines.push(`Frequency in order: ${formatFrequency(medication.frequency) ?? medication.frequency}`);
    if (pdf && pdf.din === din && pdf.release === release) {
        const passage = savedPassage(state, pdf);
        lines.push(passage ? `Monograph regimen context (PDF p. ${passage.page}): ${passage.context}`
            : 'No verified regimen passage is saved in this workspace.');
        lines.push(`Monograph SHA-256: ${pdf.sha256}`);
    }
    return lines.join('\n');
}

export function registerProductDetails(context: vscode.ExtensionContext, onDidChangeCodeLenses?: vscode.Event<void>): void {
    context.subscriptions.push(
        vscode.languages.registerCodeLensProvider('clinical-dsl', {
            onDidChangeCodeLenses,
            provideCodeLenses(document, token) {
                if (token.isCancellationRequested) return [];
                const lenses: vscode.CodeLens[] = [];
                for (const med of parseClinicalDocument(document.getText()).medication) {
                    const cst = med.$cstNode;
                    const details = productDetails(med, context.workspaceState);
                    if (!cst || !details) continue;
                    // Hidden comment tokens can be attached to the CST after the Medication.
                    const last = CstUtils.flattenCst(cst).filter(node => !node.hidden).toArray().at(-1);
                    if (!last) continue;
                    // VS Code draws a lens above its anchor. A newly completed final order
                    // gets a trailing newline; old files may end at the order's last token.
                    const line = Math.min(last.range.end.line + 1, document.lineCount - 1);
                    const anchor = new vscode.Range(line, 0, line, 0);
                    const target: ProductTarget = { uri: document.uri.toString(), version: document.version, offset: cst.offset };
                    lenses.push(new vscode.CodeLens(anchor, {
                        title: 'Product Details', command, tooltip: details, arguments: [target]
                    }));
                }
                return lenses;
            }
        }),
        vscode.commands.registerCommand(command, async (target?: ProductTarget) => {
            const doc = vscode.window.activeTextEditor?.document;
            if (!doc || !target || doc.languageId !== 'clinical-dsl' ||
                doc.uri.toString() !== target.uri || doc.version !== target.version) return;
            const med = parseClinicalDocument(doc.getText()).medication.find(m => m.$cstNode?.offset === target.offset);
            const detail = med && productDetails(med, context.workspaceState);
            if (detail) await vscode.window.showInformationMessage('Product Details', { modal: true, detail });
        })
    );
}
