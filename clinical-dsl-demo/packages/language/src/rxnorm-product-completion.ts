import { AstUtils, CstUtils, GrammarAST, GrammarUtils, type LangiumDocument } from 'langium';
import { CompletionItemKind, type CompletionItem } from 'vscode-languageserver';
import { isMedication, isPlan, type Medication } from './generated/ast.js';
import { formatProductReference, productReferenceComments } from './product-reference.js';
import { monographSourceComments, readMonographSource } from './monograph-source.js';
import type { RxNormProduct } from './rxnorm-product-search.js';

export type ProductCompletionTarget =
    | { kind: 'standalone'; start: number; end: number }
    | { kind: 'empty' | 'name' | 'bare' | 'rxcui' | 'product'; start: number; end: number; medication: Medication };

/** The visible name is built exclusively from the exact product's verified RxNorm ingredients. */
function ingredientAlias(ingredients: readonly string[], names: Set<string>, medication?: Medication): string | undefined {
    if (!ingredients?.length) return undefined;
    const components: string[] = [];
    for (const ingredient of ingredients) {
        if (typeof ingredient !== 'string') return undefined;
        const normalized = ingredient.normalize('NFKD').replace(/\p{M}/gu, '');
        const words = normalized.match(/[A-Za-z0-9_]+/g);
        if (!words?.length || /[^\x20-\x7e]/.test(normalized)) return undefined;
        components.push(words.join('_'));
    }
    const base = components.join('_').replace(/^(?=[0-9])/, '_');
    const old = medication?.name;
    if (medication?.rxcui && old?.startsWith(base + '_') && /^[2-9]\d*$|^1\d+$/.test(old.slice(base.length + 1)) &&
        !names.has(old.toLowerCase())) return old;
    let alias = base;
    for (let suffix = 2; names.has(alias.toLowerCase()); suffix++) alias = base + '_' + suffix;
    return alias;
}

/** Store the exact default in separate portable metadata. Rename its Plan references and keep the clinician's fields. */
export function productCompletion(document: LangiumDocument, target: ProductCompletionTarget,
    product: RxNormProduct, prefix: string, globalNames: Iterable<string> = []): CompletionItem | undefined {
    const text = document.textDocument;
    const source = text.getText();
    const eol = source.includes('\r\n') ? '\r\n' : '\n';
    const med = target.kind === 'standalone' ? undefined : target.medication;
    const cst = med?.$cstNode;
    const leaves = cst ? CstUtils.flattenCst(cst).filter(node => !node.hidden).toArray() : [];
    if (leaves.some(node => node.text === '{')) return undefined;
    const colon = leaves.find(node => node.text === ':');
    const declarations = AstUtils.streamContents(document.parseResult.value).toArray();
    // The prefix-masked parse can give us a different AST object at the same source offset.
    const names = new Set(declarations.filter(isMedication).filter(node => node.$cstNode?.offset !== cst?.offset &&
        typeof node.name === 'string').map(node => node.name.toLowerCase()));
    const reservedNames = new Set(names);
    for (const name of globalNames) {
        if (name.toLowerCase() !== med?.name?.toLowerCase()) reservedNames.add(name.toLowerCase());
    }
    const alias = ingredientAlias(product.ingredientNames, reservedNames, med);
    if (!alias) return undefined;

    const marker = formatProductReference(alias, product);
    const markerAt = cst?.offset ?? target.start;
    const before = source.slice(source.lastIndexOf('\n', markerAt - 1) + 1, markerAt);
    const indent = /^[ \t]*$/.test(before) ? before : '';
    const markerLine = (before === indent ? '' : eol) + marker + eol + indent;
    const makeEdit = (start: number, end: number, newText: string) => ({
        range: { start: text.positionAt(start), end: text.positionAt(end) }, newText
    });
    const additional = [];
    let replacement = '';
    if (target.kind === 'standalone') {
        replacement = markerLine + 'Medication ' + alias + ':';
    } else if (med && cst) {
        const markers = productReferenceComments(med);
        if (markers.length) {
            const [first, ...extra] = markers;
            if (first.text !== marker) additional.push(makeEdit(first.offset, first.end, marker));
            for (const old of extra) additional.push(makeEdit(old.offset, old.end, ''));
        } else {
            additional.push(makeEdit(markerAt, markerAt, markerLine));
        }
        // A prior monograph stays attached only to the same exact presentation.
        const pin = readMonographSource(med);
        if (pin.status !== 'selected' || pin.source.rxcui !== product.rxcui ||
            pin.source.release !== product.release || pin.source.din !== product.din) {
            for (const old of monographSourceComments(med)) additional.push(makeEdit(old.offset, old.end, ''));
        } else if (med.name !== alias) {
            const [old] = monographSourceComments(med);
            const renamed = old.text.replace(/^(\/\/\s*@monograph[ \t]+)\S+/i, '$1' + alias);
            additional.push(makeEdit(old.offset, old.end, renamed));
        }
        if (target.kind === 'name') replacement = alias + (colon ? '' : ':');
        if (med.name !== alias) {
            const name = GrammarUtils.findNodeForProperty(cst, 'name');
            if (!name) return undefined;
            if (target.kind !== 'name') additional.push(makeEdit(name.offset, name.end, alias));
            for (const plan of declarations.filter(isPlan)) {
                for (const ref of GrammarUtils.findNodesForProperty(plan.$cstNode, 'medication')) {
                    if (ref.text.toLowerCase() !== med.name.toLowerCase()) continue;
                    if (names.has(med.name.toLowerCase())) return undefined; // ambiguous old link
                    additional.push(makeEdit(ref.offset, ref.end, alias));
                }
            }
        }
        if (colon) {
            // Change only the whitespace immediately before a same-line colon.
            // Include the colon in this edit to keep adjacent cursor replacements distinct.
            const line = source.slice(source.lastIndexOf('\n', colon.offset - 1) + 1, colon.offset);
            const gap = /[ \t]*$/.exec(line)![0];
            if (line.trim() && gap) additional.push(makeEdit(colon.offset - gap.length, colon.end, ':'));
        }
        for (const [label, property] of [['product', 'productName'], ['rxcui', 'rxcui'], ['rxnormRelease', 'rxnormRelease']]) {
            const keywords = leaves.filter(node => GrammarAST.isKeyword(node.grammarSource) && node.grammarSource.value === label &&
                AstUtils.getContainerOfType(node.grammarSource, GrammarAST.isParserRule)?.name === 'Medication');
            const values = GrammarUtils.findNodesForProperty(cst, property).filter(node => node.length);
            if (keywords.length > 1 || values.length > 1) return undefined;
            const keyword = keywords[0];
            if (!keyword) continue;
            const tokens = [keyword, ...values];
            const comma = leaves.find(node => node.offset >= tokens.at(-1)!.end);
            if (comma?.text === ',') tokens.push(comma);
            // Leave intervening user comments in place even in legacy inline bindings.
            for (const node of tokens) {
                if (node.offset !== target.start || node.end !== target.end) additional.push(makeEdit(node.offset, node.end, ''));
            }
        }
        if (target.kind === 'bare') {
            const separator = /^[ \t]*,/.exec(source.slice(target.end));
            if (separator) additional.push(makeEdit(target.end, target.end + separator[0].length, ''));
        }
    } else return undefined;

    // Reserve a real line below a final Medication for its Product Details decoration.
    const last = Math.max(cst?.end ?? target.end, target.end);
    if (!source.slice(last).includes('\n') && !AstUtils.streamContents(document.parseResult.value).some(node =>
        node.$cstNode !== undefined && node.$cstNode.offset >= last)) {
        if (target.end === source.length) replacement += eol;
        else additional.push(makeEdit(source.length, source.length, eol));
    }
    // Remove the blank that introduced a search word, keeping separation from later fields.
    let start = target.start;
    if ((target.kind === 'empty' || target.kind === 'bare') && (target.end === source.length || /\s/.test(source[target.end]))) {
        while (start > 0 && /[ \t]/.test(source[start - 1])) start--;
    }
    return {
        label: product.name,
        data: { presentation: product.presentation, lookupQuery: product.lookupQuery, selectionReason: product.selectionReason,
            lookupMode: product.lookupMode, regimenVerified: product.regimenVerified },
        kind: CompletionItemKind.Value,
        detail: `Default · RxCUI ${product.rxcui} · DIN ${product.din}`,
        documentation: { kind: 'plaintext', value: product.selectionReason ?? 'View the verified Canadian presentation and monograph in Product Details.' },
        filterText: prefix || product.name,
        sortText: '0_default',
        preselect: true,
        command: { title: 'Apply default product fields', command: 'clinical-dsl.monograph.afterAcceptance',
            arguments: [{ uri: text.uri, alias, rxcui: product.rxcui, display: product.display, release: product.release, din: product.din }] },
        textEdit: makeEdit(start, target.end, replacement),
        ...(additional.length ? { additionalTextEdits: additional } : {})
    };
}
