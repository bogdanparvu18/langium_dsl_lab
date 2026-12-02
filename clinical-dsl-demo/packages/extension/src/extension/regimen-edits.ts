import { AstUtils, CstUtils, GrammarUtils } from 'langium';
import { formatFrequency, normalizeFrequency, monographSourceEdits, readMonographSource, readProductReference, type Model, type MonographSource, type Route } from 'clinical-dsl-language';
import { parseClinicalDocumentResult } from './context-help.js';

interface Binding {
    alias: string;
    rxcui: string;
    display?: string;
    release: string;
    din?: string;
}

function medicationAt(model: Model, positionOrAlias: number | string, release: string) {
    const medication = model.medication.find(med => typeof positionOrAlias === 'string'
        ? med.name === positionOrAlias
        : med.$cstNode && med.$cstNode.offset <= positionOrAlias && positionOrAlias <= med.$cstNode.end);
    if (!medication?.$cstNode || !medication.name || !/^[1-9]\d{0,19}$/.test(medication.rxcui ?? '')) return;
    if (model.medication.some(other => other !== medication && other.name?.toLowerCase() === medication.name.toLowerCase())) return;
    if (['rxcui', 'productName', 'rxnormRelease'].some(field =>
        GrammarUtils.findNodesForProperty(medication.$cstNode, field).length > 1)) return;
    // A legacy binding can identify the product by its release and ID.
    if ((medication.productName === undefined ? medication.rxnormRelease !== release : !medication.productName.trim()) ||
        (medication.rxnormRelease !== undefined && medication.rxnormRelease !== release)) return;
    if (readProductReference(medication).status === 'invalid') return;
    return medication;
}

export function bindingAt(text: string, positionOrAlias: number | string, release: string) {
    const medication = medicationAt(parseClinicalDocumentResult(text).value, positionOrAlias, release);
    if (!medication?.rxcui) return undefined;
    const product = readProductReference(medication);
    return { alias: medication.name, rxcui: medication.rxcui, display: medication.productName,
        din: product.status === 'selected' ? product.product.din : undefined, selection: readMonographSource(medication) };
}

export function confirmedSourceEdits(text: string, binding: Binding, reference: MonographSource, previous?: ReturnType<typeof readMonographSource>) {
    const medication = medicationAt(parseClinicalDocumentResult(text).value, binding.alias, binding.release);
    if (!medication || medication.rxcui !== binding.rxcui || medication.productName !== binding.display) return undefined;
    if (binding.din && binding.din !== reference.din) return undefined;
    if (previous) {
        const current = readMonographSource(medication);
        if (current.status !== previous.status || previous.status === 'invalid') return undefined;
        if (current.status === 'selected' && previous.status === 'selected' &&
            (current.source.sha256 !== previous.source.sha256 || current.source.din !== previous.source.din ||
                current.source.release !== previous.source.release)) return undefined;
    }
    return monographSourceEdits(medication, reference);
}

function parseDose(value: string) {
    const match = /^(\d+(?:\.\d+)?)\s*(mcg|mg|g|ml|puff|unit)$/i.exec(value.trim());
    if (!match) return undefined;
    const amount = Number(match[1]);
    if (!Number.isFinite(amount) || amount <= 0) return undefined;
    return { amount, text: match[1], unit: match[2].toLowerCase() };
}

export function validDraftDose(value: string): boolean {
    return parseDose(value) !== undefined;
}

export function validDraftFrequency(value: string): boolean {
    return normalizeFrequency(value) !== undefined;
}

const canadianRoute: Record<Route, string> = {
    PO: 'ORAL', IV: 'INTRAVENOUS', IM: 'INTRAMUSCULAR', SC: 'SUBCUTANEOUS',
    PR: 'RECTAL', SL: 'SUBLINGUAL', BUCC: 'BUCCAL'
};

interface PresentationDefaults { routes: readonly string[]; strength?: string }
export function sourceRoute(routes: readonly string[]): string | undefined {
    return routes.length === 1 ? Object.keys(canadianRoute).find(route =>
        canadianRoute[route as Route] === routes[0].trim().toUpperCase()) : undefined;
}

export function sourceStrength(input?: string): string | undefined {
    if (!input) return undefined;
    const match = /^(\d+(?:\.\d+)?)\s*(mcg|mg|g)(?:\s*\/\s*(?:(\d+(?:\.\d+)?)\s*)?(ml))?$/i.exec(input.trim());
    if (!match || !Number.isFinite(Number(match[1])) || Number(match[1]) <= 0 ||
        (match[3] && (!Number.isFinite(Number(match[3])) || Number(match[3]) <= 0))) return undefined;
    const mass = match[1] + ' ' + match[2].toLowerCase();
    return match[4] ? mass + '/' + (match[3] ? match[3] + ' ' : '') + 'ml' : mass;
}

/** Add only missing fields. Presentation data supplies strength/route; one PDF instruction supplies dose/frequency. */
export function regimenEdits(source: string, binding: Binding, dose?: string, frequency?: string,
    supportedRoutes?: readonly string[], defaults?: PresentationDefaults) {
    const parsedDose = dose && parseDose(dose);
    const canonicalFrequency = frequency && normalizeFrequency(frequency);
    const frequencyText = frequency && formatFrequency(frequency);
    if ((dose !== undefined || frequency !== undefined) && (!parsedDose || !canonicalFrequency || !frequencyText)) return undefined;
    const parsed = parseClinicalDocumentResult(source);
    const medication = medicationAt(parsed.value, binding.alias, binding.release);
    const cst = medication?.$cstNode;
    if (!medication || !cst || medication.rxcui !== binding.rxcui || medication.productName !== binding.display ||
        !GrammarUtils.findNodeForKeyword(cst, ':')) return undefined;
    if (binding.din) {
        const reference = readProductReference(medication);
        if (reference.status !== 'selected' || reference.product.din !== binding.din) return undefined;
    }
    if (parsed.parserErrors.length || parsed.lexerErrors.length) {
        // Parse recovery can omit incomplete or unrecognized fields from the CST.
        // Isolate this declaration so unrelated unfinished orders can still be edited.
        const next = AstUtils.streamContents(parsed.value).map(node => node.$cstNode?.offset)
            .filter((offset): offset is number => offset !== undefined && offset > cst.offset).reduce(
                (end, offset) => Math.min(end, offset), source.length);
        const isolated = parseClinicalDocumentResult(source.slice(cst.offset, next));
        if (isolated.parserErrors.length || isolated.lexerErrors.length || isolated.value.medication.length !== 1) return undefined;
    }
    for (const field of ['amount', 'unit', 'frequency', 'route', 'productStrength']) {
        if (GrammarUtils.findNodesForProperty(cst, field).length > 1) return undefined;
    }
    const hasDose = medication.amount !== undefined;
    const hasFrequency = medication.frequency !== undefined;
    const route = medication.route;
    if (route && supportedRoutes?.length && !supportedRoutes.some(value => value.trim().toUpperCase() === canadianRoute[route])) return undefined;
    const strength = sourceStrength(defaults?.strength);
    if (strength && medication.productStrength && medication.productStrength !== strength) return undefined;
    const fields: string[] = [];
    if (parsedDose && frequencyText && !(hasDose && hasFrequency)) {
        if (hasDose && (medication.amount !== parsedDose.amount || medication.unit !== parsedDose.unit)) return undefined;
        if (hasFrequency && normalizeFrequency(medication.frequency!) !== canonicalFrequency) return undefined;
    }
    const addedRegimen = !!(parsedDose && (!hasDose || !hasFrequency));
    if (parsedDose && !hasDose) fields.push(`dose ${parsedDose.text} ${parsedDose.unit}`);
    const defaultRoute = defaults && sourceRoute(defaults.routes);
    if (defaultRoute && !route) fields.push('route ' + defaultRoute);
    if (frequencyText && !hasFrequency) fields.push('frequency ' + frequencyText);
    if (strength && !medication.productStrength) fields.push('strength ' + strength);
    if (!fields.length) return [];
    const last = CstUtils.flattenCst(cst).filter(node => !node.hidden).toArray().at(-1);
    if (!last) return undefined;
    const suffix = source[last.end] && !/\s/.test(source[last.end]) ? ' ' : '';
    return [{ start: last.end, end: last.end, text: ' ' + fields.join(' ') + suffix, addedRegimen }];
}
