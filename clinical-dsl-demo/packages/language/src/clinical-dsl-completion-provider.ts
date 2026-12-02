import { AstUtils, CstUtils, GrammarAST, GrammarUtils, type AstNode, type CstNode, type LangiumDocument, type MaybePromise, URI } from 'langium';
import {
    DefaultCompletionProvider,
    type CompletionAcceptor,
    type CompletionContext,
    type LangiumServices,
    type NextFeature
} from 'langium/lsp';

import { DEMO_AMOUNT_OPTIONS } from './clinical-dsl-presets.js';
import { isMedication, isPlan } from './generated/ast.js';
import { CancellationTokenSource, CompletionItemKind, LSPErrorCodes, ResponseError, type CancellationToken, type CompletionItem, type CompletionParams, type CompletionList, type Connection, type InitializeParams } from 'vscode-languageserver';
import { CatalogServiceError, RxNormProductSearch, searchOptions } from './rxnorm-product-search.js';
import { productCompletion, type ProductCompletionTarget } from './rxnorm-product-completion.js';
import { findProductTarget } from './rxnorm-completion-target.js';

type ProductCursor = { document: LangiumDocument; version: number; target: ProductCompletionTarget; prefix: string };
type DefaultProductRequest = CompletionParams & { version: number; commit?: boolean; expectedRxcui?: string };

/** Fictional items for testing the editor, NOT a clinical formulary. */
const MEDICATION_CATALOG: ReadonlyArray<{
    name: string;
    description: string;
}> = [
    { name: 'DemoMedA', description: 'Fictional medication A for syntax testing.' },
    { name: 'DemoMedB', description: 'Fictional medication B for syntax testing.' },
    { name: 'DemoMedC', description: 'Fictional medication C for syntax testing.' }
];

/** Adds name suggestions, preserving Langium keyword/reference completion. */
export class ClinicalDslCompletionProvider extends DefaultCompletionProvider {
    private readonly productSearch = new RxNormProductSearch();
    private readonly parsers: LangiumServices['parser'];
    private readonly connection?: Connection;
    private readonly documents;
    private readonly references;
    private readonly index;
    private readonly lock;
    private readonly nativeRequests = new Set<string>();
    private rxnormOptions: unknown;
    private resourceConfiguration = false;
    private defaultOnTab = false;
    private configurationEpoch = 0;
    private sequence = 0;
    private readonly requests = new Map<string, number>();
    private readonly pending = new Map<string, CancellationTokenSource>();

    constructor(services: LangiumServices) {
        super(services);
        this.parsers = services.parser;
        this.connection = services.shared.lsp.Connection;
        this.documents = services.shared.workspace.LangiumDocuments;
        this.references = services.references.References;
        this.index = services.shared.workspace.IndexManager;
        this.lock = services.shared.workspace.WorkspaceLock;
        this.connection?.onNotification('clinical-dsl/configureRxNormSearch', options => this.configureRxNorm(options));
        this.connection?.onRequest('clinical-dsl/defaultProductAt', async (params: DefaultProductRequest, token) => {
            if (!this.defaultOnTab || !params?.textDocument?.uri || !params.position ||
                (params.commit !== undefined && typeof params.commit !== 'boolean') ||
                (params.expectedRxcui !== undefined && !/^[1-9][0-9]{0,19}$/.test(params.expectedRxcui))) return null;
            const uri = URI.parse(params.textDocument.uri);
            const cursor = await this.lock.read(async () => {
                const doc = this.documents.getDocument(uri);
                return doc && doc.textDocument.version === params.version && !token.isCancellationRequested
                    ? this.productCursor(doc, params) : undefined;
            });
            if (!cursor) return null;
            // The catalog and monograph may be cold. Hold no workspace lock during either HTTP request.
            const result = await this.getProductCompletion(cursor, params, token, params);
            if (result?.externalReference) {
                throw new ResponseError(LSPErrorCodes.RequestFailed,
                    'Another file prescribes this Medication. Rename it across the workspace before applying a different substance.',
                    { reason: 'externalMedicationReferences' });
            }
            return result?.item ?? null;
        });
        // Standard Langium completion owns a read lock. Cancel it for any writer; native lookups recheck
        // the global index at completion and can continue while another document changes.
        const cancelPending = ({ document }: { document: { uri: string } }) => {
            for (const [uri, source] of this.pending) {
                if (!this.nativeRequests.has(uri) || uri === document.uri) source.cancel();
            }
        };
        services.shared.workspace.TextDocuments.onDidChangeContent(cancelPending);
        services.shared.workspace.TextDocuments.onDidOpen(cancelPending);
        services.shared.workspace.TextDocuments.onDidClose(cancelPending);
    }

    protected override initialize(params: InitializeParams): void {
        super.initialize(params);
        this.defaultOnTab = params.initializationOptions?.defaultProductOnTab === true;
        this.resourceConfiguration = params.capabilities.workspace?.configuration === true;
        this.configureRxNorm(params.initializationOptions?.rxnormSearch);
    }

    configureRxNorm(options: unknown): void {
        this.rxnormOptions = options;
        this.configurationEpoch++;
        this.productSearch.clear();
        for (const source of this.pending.values()) source.cancel();
    }

    override async getCompletion(document: LangiumDocument, params: CompletionParams, cancelToken?: CancellationToken): Promise<CompletionList | undefined> {
        const syntax = await this.getSyntaxCompletion(document, params, cancelToken);
        if (this.defaultOnTab || cancelToken?.isCancellationRequested) return syntax;
        const cursor = this.productCursor(document, params);
        const product = cursor && await this.getProductCompletion(cursor, params, cancelToken);
        if (!product) return syntax;
        const items = syntax?.items ?? [];
        if (!product.item) return { items, isIncomplete: true };
        return { isIncomplete: true, items: product.empty ? [product.item, ...items] : [product.item] };
    }

    private productCursor(document: LangiumDocument, params: CompletionParams): ProductCursor | undefined {
        const offset = document.textDocument.offsetAt(params.position);
        const text = document.textDocument.getText();
        const target = findProductTarget(text, offset, document.parseResult.value, this.parsers);
        if (!target) return undefined;
        const quoted = target.kind === 'rxcui' || target.kind === 'product';
        return { document, target, version: document.textDocument.version, prefix: text.slice(target.start + (quoted ? 1 : 0), offset) };
    }

    private async getProductCompletion(cursor: ProductCursor, params: CompletionParams, cancelToken?: CancellationToken, native?: DefaultProductRequest)
        : Promise<{ item?: CompletionItem; empty?: boolean; externalReference?: boolean } | undefined> {
        const { document, version, prefix, target } = cursor;
        const uri = document.uri.toString();
        const request = ++this.sequence;
        const epoch = this.configurationEpoch;
        this.pending.get(uri)?.cancel();
        const cancellation = new CancellationTokenSource();
        const subscription = cancelToken?.onCancellationRequested(() => cancellation.cancel());
        if (cancelToken?.isCancellationRequested) cancellation.cancel();
        this.pending.set(uri, cancellation);
        if (native) this.nativeRequests.add(uri);
        else this.nativeRequests.delete(uri);
        this.requests.set(uri, request);
        const current = () => !cancellation.token.isCancellationRequested && this.requests.get(uri) === request &&
            this.configurationEpoch === epoch && document.textDocument.version === version &&
            (this.documents.getDocument(document.uri)?.textDocument.version ?? version) === version;
        try {
            if (!current()) return undefined;
            const result = {};
            // Re-request as a prefix grows, including after an empty/too-short result.
            if (prefix.length < 2 && target.kind !== 'empty') return result;
            let configured = this.rxnormOptions;
            if (this.resourceConfiguration && this.connection) {
                let timer: ReturnType<typeof setTimeout> | undefined;
                let listener: { dispose(): void } | undefined;
                try {
                    // A client configuration RPC must not hold the workspace lock
                    // after a document edit, even when that client is unresponsive.
                    const settings = await Promise.race([
                        this.connection.workspace.getConfiguration({ scopeUri: uri, section: 'clinicalDsl.rxnorm' }),
                        new Promise<undefined>(resolve => {
                            timer = setTimeout(() => resolve(undefined), 1000);
                            listener = cancellation.token.onCancellationRequested(() => resolve(undefined));
                            if (cancellation.token.isCancellationRequested) resolve(undefined);
                        })
                    ]);
                    if (!current()) return undefined;
                    if (!settings) return result;
                    configured = { enabled: settings?.searchEnabled, url: settings?.searchUrl, release: settings?.release, defaultProducts: settings?.defaultProducts };
                } catch { return current() ? result : undefined; }
                finally { if (timer) clearTimeout(timer); listener?.dispose(); }
            }
            const options = searchOptions(configured);
            if (!options || !current()) return result;
            const product = await this.productSearch.search(prefix, options, cancellation.token, target.kind === 'empty' ? target.medication.name : undefined,
                !!native && native.commit !== false, native?.expectedRxcui, !!native);
            if (!current()) return undefined;
            if (!product || (!native && product.lookupMode === 'catalog' && !product.regimenVerified)) return result;
            const finish = (live: ProductCursor) => {
                if (!current() || live.version !== version || live.target.kind !== target.kind || live.prefix !== prefix ||
                    live.target.start !== target.start || live.target.end !== target.end) return undefined;
                const globalNames = this.index.allElements('Medication').filter(e => e.documentUri.toString() !== uri).map(e => e.name);
                const binding = live.target;
                const item = productCompletion(live.document, binding, product, prefix, globalNames);
                const alias: string | undefined = item?.command?.arguments?.[0]?.alias;
                if (alias && binding.kind !== 'standalone' && alias.toLowerCase() !== binding.medication.name.toLowerCase()) {
                    // Never leave another document pointing at the old name.
                    const original = AstUtils.streamContents(live.document.parseResult.value).filter(isMedication)
                        .find(med => med.$cstNode?.offset === binding.medication.$cstNode?.offset);
                    if (original && this.references.findReferences(original, {}).some(ref => ref.sourceUri.toString() !== uri)) {
                        return { externalReference: true };
                    }
                }
                return item ? { item, empty: binding.kind === 'empty' } : result;
            };
            if (!native) return finish(cursor);
            return await this.lock.read(async () => {
                const latest = this.documents.getDocument(document.uri);
                const live = latest && latest.textDocument.version === version && this.productCursor(latest, params);
                return live ? finish(live) : undefined;
            });
        } catch (error) {
            if (error instanceof CatalogServiceError) {
                if (!current()) return undefined;
                throw new ResponseError(LSPErrorCodes.RequestFailed, error.message, { reason: 'catalogServiceFailure' });
            }
            throw error;
        } finally {
            if (this.requests.get(uri) === request) this.requests.delete(uri);
            if (this.pending.get(uri) === cancellation) {
                this.pending.delete(uri);
                this.nativeRequests.delete(uri);
            }
            subscription?.dispose();
            cancellation.dispose();
        }
    }

    private async getSyntaxCompletion(document: LangiumDocument, params: CompletionParams, cancelToken?: CancellationToken): Promise<CompletionList | undefined> {
        const result = await super.getCompletion(document, params, cancelToken);
        if (!result) return result;
        const offset = document.textDocument.offsetAt(params.position);
        const declarations = AstUtils.streamContents(document.parseResult.value)
            .filter(node => !!node.$cstNode).toArray().sort((a, b) => a.$cstNode!.offset - b.$cstNode!.offset);
        const declaration = declarations.filter(node => node.$cstNode!.offset <= offset).at(-1);
        if (!declaration || !isPlan(declaration) || !declaration.$cstNode) return result;
        const cst = declaration.$cstNode;
        const lexed = this.lexer.tokenize(document.textDocument.getText());
        const insideComment = lexed.hidden.some(token => token.startOffset <= offset &&
            (token.tokenType.name === 'SL_COMMENT' ? offset <= token.endOffset! + 1 :
                token.tokenType.name === 'ML_COMMENT' && offset < token.endOffset! + 1));
        const insideString = lexed.tokens.some(token => token.tokenType.name === 'STRING' &&
            token.startOffset < offset && offset < token.endOffset! + 1);
        if (insideComment || insideString) return { ...result, items: [] };
        const left = document.textDocument.getText().slice(cst.offset, offset);
        // Langium's unordered-group completion can skip the remaining Plan field.
        // Fill that gap only at a field boundary, never inside a reference value.
        const fragment = /[A-Za-z_]\w*$/.exec(left)?.[0] ?? '';
        const tokenStart = offset - fragment.length;
        const previous = CstUtils.flattenCst(cst).filter(node => !node.hidden && node.end <= tokenStart).toArray().at(-1);
        const propertyNodes = ['patient', 'medication'].flatMap(property => GrammarUtils.findNodesForProperty(cst, property));
        const boundary = previous && (previous.text === ':' || previous.text === ',' ||
            propertyNodes.some(node => node.end === previous.end));
        if (!boundary) return result;
        const keywords = [['for', 'patient'], ['prescribe', 'medication']] as const;
        const missing = keywords.filter(([keyword, property]) =>
            keyword.startsWith(fragment.toLowerCase()) && !GrammarUtils.findNodesForProperty(cst, property).some(node => node.length > 0));
        if (!missing.length) return result;
        result.items = result.items.filter(item => !['patient', 'Patient', 'medication', 'plan', 'show'].includes(item.label));
        for (const [keyword] of missing) {
            if (!result.items.some(item => item.label === keyword)) result.items.push({
                label: keyword,
                kind: CompletionItemKind.Keyword,
                textEdit: {range: {start: document.textDocument.positionAt(tokenStart), end: params.position}, newText: keyword}
            });
        }
        return result;
    }

    protected override completionFor(
        context: CompletionContext,
        next: NextFeature,
        acceptor: CompletionAcceptor
    ): MaybePromise<void> {
        if (GrammarAST.isKeyword(next.feature) && next.feature.value === 'rxnormRelease') return;
        const assignment = AstUtils.getContainerOfType(
            next.feature, GrammarAST.isAssignment
        );
        const rule = AstUtils.getContainerOfType(
            next.feature, GrammarAST.isParserRule
        );


        const property = this.fieldProperty(next.feature, rule, assignment);
        if (property && this.hasOtherOccurrence(context, property, next.feature)) {
            return;
        }

        if (GrammarAST.isRuleCall(next.feature) && rule?.name === 'DoseAmount') {
            DEMO_AMOUNT_OPTIONS.forEach((amount, index) => {
                const text = String(amount);
                acceptor(context, {
                    label: text,
                    insertText: text,
                    detail: 'Prototype amount — select a unit next',
                    documentation: 'Fictional test value. Not a patient-specific dose recommendation.',
                    sortText: String(index).padStart(3, '0'),
                    preselect: false
                });
            });
            return;
        }

        // Restrict the catalog to the declaration's `Medication.name=Identifier`.
        // Other name declarations and cross-references keep their normal behavior.
        if (
            GrammarAST.isRuleCall(next.feature) &&
            ['ID', 'Identifier'].includes(next.feature.rule.ref?.name ?? '') &&
            assignment?.feature === 'name' &&
            rule?.name === 'Medication'
        ) {
            if (this.defaultOnTab) return;
            for (const item of MEDICATION_CATALOG) {
                acceptor(context, {
                    label: item.name,
                    insertText: item.name,
                    detail: 'Demo catalog — not prescribing advice',
                    documentation: item.description +
                        '\nEnter the quantity, unit, route, and frequency explicitly.',
                    sortText: item.name
                });
            }
            return;
        }

        return super.completionFor(context, next, acceptor);
    }

    /** Suppress a field already present elsewhere, including after the cursor. */
    protected hasOtherOccurrence(context: CompletionContext, property: string, feature: GrammarAST.AbstractElement): boolean {
        const declaration = context.node && AstUtils.getContainerOfType(context.node,
            (node: AstNode) => isMedication(node) || isPlan(node));
        const cst = declaration?.$cstNode;
        if (!cst) return false;
        const occurrences = GrammarUtils.findNodesForProperty(cst, property);
        if (!occurrences.length) return false;

        // Replacing a value in an existing field is permitted. Completion of the
        // next (empty) token is not a replacement, even when it touches its end.
        const overlapsReplacement = (node: CstNode) => context.tokenOffset < context.tokenEndOffset &&
            node.offset < context.tokenEndOffset && node.end > context.tokenOffset;
        if (!GrammarAST.isKeyword(feature) || !FIELD_KEYWORDS.has(feature.value)) {
            return occurrences.some(node => !overlapsReplacement(node));
        }

        // Field labels live outside their assigned value's CST node. Associate
        // the label being edited with the first following assigned value.
        const label = CstUtils.flattenCst(cst).find(node =>
            GrammarAST.isKeyword(node.grammarSource) &&
            node.grammarSource.value === feature.value && overlapsReplacement(node));
        const activeOccurrence = label && occurrences.find(node => node.offset >= label.end);
        return occurrences.some(node => node !== activeOccurrence);
    }

    protected fieldProperty(feature: GrammarAST.AbstractElement,
        rule: GrammarAST.ParserRule | undefined, assignment: GrammarAST.Assignment | undefined): string | undefined {
        if (GrammarAST.isKeyword(feature) && FIELD_KEYWORDS.has(feature.value)) {
            return FIELD_KEYWORDS.get(feature.value);
        }
        if (assignment && (rule?.name === 'Medication' || rule?.name === 'Plan')) {
            return assignment.feature === 'name' ? undefined : assignment.feature;
        }
        return RULE_FIELDS.get(rule?.name ?? '');
    }

}


const FIELD_KEYWORDS = new Map([
    ['dose', 'amount'], ['route', 'route'], ['frequency', 'frequency'],
    ['strength', 'productStrength'], ['doseForm', 'doseForm'], ['product', 'productName'], ['rxcui', 'rxcui'], ['rxnormRelease', 'rxnormRelease'],
    ['for', 'patient'], ['prescribe', 'medication']
]);
const RULE_FIELDS = new Map([
    ['DoseAmount', 'amount'], ['Unit', 'unit'], ['Route', 'route'], ['Frequency', 'frequency'], ['FrequencyCode', 'frequency'],
    ['ProductStrength', 'productStrength'], ['UnquotedStrength', 'productStrength'],
    ['ProductForm', 'doseForm'], ['UnquotedForm', 'doseForm']
]);
