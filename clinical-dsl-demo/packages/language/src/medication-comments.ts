import { CstUtils, type CstNode } from 'langium';
import type { Medication } from './generated/ast.js';

export function matchesMedicationComment(node: CstNode, marker: RegExp): boolean {
    if (!CstUtils.isCommentNode(node, ['SL_COMMENT']) || !marker.test(node.text)) return false;
    const text = node.root.fullText;
    const line = Math.max(text.lastIndexOf('\n', node.offset - 1), text.lastIndexOf('\r', node.offset - 1)) + 1;
    return /^[\t ]*$/.test(text.slice(line, node.offset));
}

/** Only stand-alone single-line comment tokens leading into this declaration
 * can identify its source. A string literal or comment on the previous order cannot. */
export function leadingMedicationComments(medication: Medication, marker: RegExp): CstNode[] {
    const cst = medication.$cstNode;
    if (!cst) return [];
    const matches: CstNode[] = [];
    let prev = CstUtils.getPreviousNode(cst);
    while (prev?.hidden) {
        if (matchesMedicationComment(prev, marker)) matches.push(prev);
        prev = CstUtils.getPreviousNode(prev);
    }
    return matches.reverse();
}
