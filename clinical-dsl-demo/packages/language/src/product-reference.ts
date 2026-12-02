import { CstUtils, GrammarUtils, type CstNode } from 'langium';
import type { Medication, Model } from './generated/ast.js';
import { leadingMedicationComments, matchesMedicationComment } from './medication-comments.js';

export interface ProductReference {
    rxcui: string;
    release: string;
    din: string;
    display: string;
}

type ReferenceResult = { status: 'selected'; product: ProductReference } | { status: 'missing' } | { status: 'invalid'; message: string };

const marker = /^\/\/\s*@rxnorm\b/i;
const reference = /^\/\/\s*@rxnorm[ \t]+([a-z_][a-z_0-9]*)[ \t]+([1-9][0-9]{0,19})[ \t]+(\d{4}-\d{2}-\d{2})[ \t]+(\d{8})[ \t]+(".*")[ \t]*$/i;

export function productReferenceComments(medication: Medication): CstNode[] {
    return leadingMedicationComments(medication, marker);
}

export function orphanProductReferences(model: Model): CstNode[] {
    const root = model.$cstNode?.root;
    if (!root) return [];
    const attached = new Set(model.medication.flatMap(productReferenceComments));
    return CstUtils.flattenCst(root).filter(node =>
        node.hidden && matchesMedicationComment(node, marker) && !attached.has(node)).toArray();
}

export function formatProductReference(alias: string, product: ProductReference): string {
    return `// @rxnorm ${alias} ${product.rxcui} ${product.release} ${product.din} ${JSON.stringify(product.display)}`;
}

/** Read the attached reference from source, even after the parser projected it into the AST. */
export function readProductReference(medication: Medication): ReferenceResult {
    const comments = productReferenceComments(medication);
    if (!comments.length) return { status: 'missing' };
    const malformed = { status: 'invalid', message: 'Invalid or duplicate RxNorm product reference. Reapply the configured product default.' } as const;
    const match = comments.length === 1 && reference.exec(comments[0].text);
    if (!match) return malformed;
    const [, alias, rxcui, release, din, label] = match;
    if (alias !== medication.name) return { status: 'invalid', message: 'The RxNorm reference belongs to a different Medication. Reapply the product default.' };
    const date = new Date(release + 'T00:00:00Z');
    if (release.startsWith('0000') || !Number.isFinite(date.getTime()) || date.toISOString().slice(0, 10) !== release) return malformed;
    if (['productName', 'rxcui', 'rxnormRelease'].some(field => GrammarUtils.findNodeForProperty(medication.$cstNode, field))) {
        return { status: 'invalid', message: 'This Medication has both a product reference and inline product information. Keep one binding.' };
    }
    let display: unknown;
    try { display = JSON.parse(label); } catch { return malformed; }
    if (typeof display !== 'string' || !display.trim() || display.length > 2000 || /[\u0000-\u001f\u007f\u2028\u2029]/.test(display)) return malformed;
    return { status: 'selected', product: { rxcui, release, din, display } };
}
