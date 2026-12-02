import * as vscode from 'vscode';
import { monographIssueRange, readMonographSource, readProductReference, type Medication } from 'clinical-dsl-language';
import { parseClinicalDocument } from './context-help.js';
import * as path from 'node:path';
import * as os from 'node:os';
import { access, mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { spawn, type ChildProcess } from 'node:child_process';

const CONFIG = 'clinicalDsl.rxnorm';
const RESOLVE = 'clinical-dsl.rxnorm.resolve';
const PASSWORD = 'clinical-dsl.rxnorm.setPassword';

interface Position { line: number; character: number; offset: number }
interface Concept { rxcui: string; display: string; tty: string; release?: string }
interface ProductBinding { rxcui: string; display?: string; release: string }
interface MonographSource { din: string; sha256: string }
interface MonographIssue { field: 'dose' | 'frequency' | 'source'; message: string }
interface MonographValidation {
    status: 'withinMonograph' | 'outsideMonograph' | 'unverified';
    din?: string;
    sha256?: string;
    page?: number;
    context?: string;
    evidence?: string;
    issues: MonographIssue[];
}
interface Mention {
    id: string;
    orderId: string;
    originalText: string;
    role: string;
    productStrength?: string;
    doseForm?: string;
    productBinding?: ProductBinding;
    dose: { amount: number; unit: string };
    frequency: string;
    route: string;
    monographSource?: MonographSource;
    source: { uri: string; start: Position; end: Position; text: string };
}
interface Request {
    schemaVersion: string;
    policyVersion: string;
    document: { uri: string; text: string };
    mentions: Mention[];
}
interface Resolution {
    mention: Mention;
    status: string;
    initialConcept?: Concept | null;
    selectedProduct?: Concept | null;
    productEvidence?: Record<string, unknown> | null;
    ingredients: { concept: Concept }[];
    diagnostics: string[];
    monographValidation?: MonographValidation;
    candidates?: { concept: Concept }[];
}
interface Report {
    schemaVersion: string;
    terminologyRelease: string;
    terminologyScope: string;
    snapshotFingerprint: string;
    resolutions: Resolution[];
}

export type RxNormPreviewState =
    | { kind: 'notChecked' }
    | { kind: 'pending' }
    | { kind: 'failed' }
    | { kind: 'complete'; report: Report; resolution: Resolution };

export interface RxNormPreviewProvider {
    readonly onDidChange: vscode.Event<void>;
    getPreview(document: vscode.TextDocument, planName: string): RxNormPreviewState;
}

interface Snapshot {
    version: number;
    generation: number;
    state: { kind: 'pending' } | { kind: 'failed' } | { kind: 'complete'; report: Report };
}

function configuration(uri?: vscode.Uri): vscode.WorkspaceConfiguration {
    return vscode.workspace.getConfiguration(CONFIG, uri);
}

function passwordKey(config: vscode.WorkspaceConfiguration): string {
    return JSON.stringify([
        CONFIG, config.get('pgHost', '127.0.0.1'), config.get('pgPort', 5432),
        config.get('pgDatabase', 'scala_testing_lab'), config.get('pgUser', 'scala_lab')
    ]);
}

function sbtPath(file: string): string {
    // This argument is parsed by sbt as well as by the application. No shell is used.
    if (/[";\r\n]/.test(file)) throw new Error('The temporary path cannot contain quotes, semicolons or newlines.');
    return `"${file.replace(/\\/g, '/')}"`;
}

function parseJson<T>(text: string): T {
    return JSON.parse(text.replace(/^\uFEFF/, '')) as T;
}

/** The bridge is installed separately. Check the saved DSL before accepting its bindings. */
function checkExportBindings(request: Request, release: string) {
    const model = parseClinicalDocument(request.document.text);
    const plans = new Map(model.plan.map(plan => [plan.name.toLowerCase(), plan]));
    const shown = new Map(model.display.map(statement => {
        const plan = plans.get(statement.plan.$refText.toLowerCase());
        return [plan?.name, plan?.medication.$refText.toLowerCase()];
    }));
    if (!shown.size || shown.size !== request.mentions.length || new Set(request.mentions.map(m => m.orderId)).size !== shown.size ||
        request.mentions.some(m => shown.get(m.orderId) !== m.originalText.toLowerCase())) {
        throw new Error('The exporter did not preserve every shown plan and its medication. Update the Scala bridge and retry.');
    }
    const declarations = new Map(model.medication.map(medication => [medication.$cstNode?.offset, medication]));
    for (const mention of request.mentions) {
        const medication = declarations.get(mention.source.start.offset);
        const binding = mention.productBinding;
        if (!medication || medication.name !== mention.originalText ||
            medication.rxcui !== binding?.rxcui || medication.productName !== binding?.display ||
            (binding && binding.release !== (medication.rxnormRelease ?? release))) {
            throw new Error('The RxNorm exporter did not preserve the medication selection. Update the Scala bridge and retry.');
        }
        const reference = readProductReference(medication);
        if (reference.status === 'invalid') throw new Error(reference.message);
        const selected = readMonographSource(medication);
        if (selected.status === 'invalid') throw new Error(selected.message);
        const source = selected.status === 'selected' ? selected.source : undefined;
        if (source?.din !== mention.monographSource?.din || source?.sha256 !== mention.monographSource?.sha256 ||
            (source && (source.release !== release || request.schemaVersion !== '3' ||
                request.policyVersion !== 'explicit-monograph-v1'))) {
            throw new Error('The exported monograph source differs from the saved Medication. Check the Scala bridge and configured release.');
        }
        if (medication.productStrength !== mention.productStrength || medication.doseForm !== mention.doseForm) {
            throw new Error('The exporter did not preserve the product strength or dose form in the saved Medication.');
        }
        if (medication.amount !== mention.dose?.amount || medication.unit !== mention.dose?.unit ||
            medication.frequency !== mention.frequency || medication.route !== mention.route) {
            throw new Error('The exporter did not preserve the dose, route and frequency in the saved Medication.');
        }
    }
    return declarations;
}

function checkReport(text: string, request: Request, release: string, strict: boolean): Report {
    const report = parseJson<Report>(text);
    if (report.schemaVersion !== '2' || report.terminologyRelease !== release ||
        typeof report.terminologyScope !== 'string' || typeof report.snapshotFingerprint !== 'string' ||
        !Array.isArray(report.resolutions) || report.resolutions.length !== request.mentions.length) {
        throw new Error('Unexpected Scala report. Check the versions of the bridge and Scala project.');
    }
    const remaining = new Map(request.mentions.map(m => [m.id, m]));
    for (const result of report.resolutions) {
        const expected = remaining.get(result.mention?.id);
        if (!expected || JSON.stringify(result.mention.source) !== JSON.stringify(expected.source) ||
            result.mention.originalText !== expected.originalText || result.mention.role !== expected.role ||
            result.mention.orderId !== expected.orderId ||
            result.mention.productStrength !== expected.productStrength || result.mention.doseForm !== expected.doseForm ||
            result.mention.productBinding?.rxcui !== expected.productBinding?.rxcui ||
            result.mention.productBinding?.release !== expected.productBinding?.release ||
            result.mention.productBinding?.display !== expected.productBinding?.display ||
            !['resolved', 'unresolved', 'productNotFound', 'needsClarification', 'invalidRole'].includes(result.status) ||
            !Array.isArray(result.ingredients) || !Array.isArray(result.diagnostics)) {
            throw new Error('Scala returned an inconsistent resolution report.');
        }
        if (result.mention.monographSource?.din !== expected.monographSource?.din ||
            result.mention.monographSource?.sha256 !== expected.monographSource?.sha256 ||
            result.mention.dose?.amount !== expected.dose.amount || result.mention.dose?.unit !== expected.dose.unit ||
            result.mention.frequency !== expected.frequency || result.mention.route !== expected.route) {
            throw new Error('The Scala report does not match the source, dose, route or frequency that was exported.');
        }
        const check = result.monographValidation;
        if (expected.productBinding || strict) {
            const pinned = expected.monographSource;
            if (!check || !['withinMonograph', 'outsideMonograph', 'unverified'].includes(check.status) ||
                check.din !== pinned?.din || check.sha256 !== pinned?.sha256 ||
                !Array.isArray(check.issues) || check.issues.some(issue => !issue ||
                    !['dose', 'frequency', 'source'].includes(issue.field) || typeof issue.message !== 'string' || !issue.message.trim()) ||
                (check.status === 'withinMonograph' ? check.issues.length !== 0 : check.issues.length === 0) ||
                (check.status !== 'unverified' && (!pinned || !Number.isSafeInteger(check.page) || check.page! < 1 ||
                    typeof check.context !== 'string' || !check.context.trim() || typeof check.evidence !== 'string' || !check.evidence.trim()))) {
                throw new Error('Scala did not return a matching monograph check for the selected product. Update the Scala service and retry.');
            }
        } else if (check) {
            throw new Error('Scala returned a monograph check for a medication without a selected product.');
        }
        if (result.status === 'resolved' && (!result.initialConcept ||
            !/^\d+$/.test(result.initialConcept.rxcui) ||
            typeof result.initialConcept.display !== 'string' || typeof result.initialConcept.tty !== 'string')) {
            throw new Error('A resolved medication has no valid RxNorm concept.');
        }
        if (check && check.status !== 'unverified' && result.status !== 'resolved') {
            throw new Error('Scala reported a monograph check for a product that was not resolved.');
        }
        if (expected.productBinding && result.status === 'resolved' &&
            (expected.productBinding.release !== release ||
             result.selectedProduct?.rxcui !== expected.productBinding.rxcui ||
             result.selectedProduct.release !== expected.productBinding.release ||
             (expected.productBinding.display !== undefined && result.selectedProduct.display !== expected.productBinding.display) ||
             !['SCD', 'SBD'].includes(result.selectedProduct.tty))) {
            throw new Error('Scala returned a different product or release from the explicit RxCUI selection.');
        }
        remaining.delete(expected.id);
    }
    return report;
}

function monographError(resolution: Resolution, strict: boolean): boolean {
    const status = resolution.monographValidation?.status;
    return status === 'outsideMonograph' || (status === 'unverified' && (strict || !!resolution.mention.monographSource));
}

function monographDiagnostics(check: MonographValidation, medication: Medication | undefined, fallback: vscode.Range,
    severity: vscode.DiagnosticSeverity): vscode.Diagnostic[] {
    const citation = check.din ? ` DIN ${check.din}${check.page ? `, PDF p. ${check.page}` : ''}.` : '';
    return check.issues.map(issue => {
        const range = medication && monographIssueRange(medication, issue.field);
        const target = range ? new vscode.Range(range.start.line, range.start.character,
            range.end.line, range.end.character) : fallback;
        const diagnostic = new vscode.Diagnostic(target, issue.message + citation, severity);
        diagnostic.source = 'Health Canada / Scala';
        diagnostic.code = 'MONOGRAPH_' + issue.field.toUpperCase();
        return diagnostic;
    });
}

/** UI orchestration only. Langium validates/export AST; Scala owns terminology resolution. */
export function registerRxNorm(context: vscode.ExtensionContext): RxNormPreviewProvider {
    const output = vscode.window.createOutputChannel('Clinical DSL RxNorm');
    const diagnostics = vscode.languages.createDiagnosticCollection('clinical-dsl-rxnorm');
    const generations = new Map<string, number>();
    const snapshots = new Map<string, Snapshot>();
    const changed = new vscode.EventEmitter<void>();
    let queue: Promise<void> = Promise.resolve();
    let activeChild: ChildProcess | undefined;
    let disposed = false;

    function invalidate(document: vscode.TextDocument): number {
        const uri = document.uri.toString();
        const next = (generations.get(uri) ?? 0) + 1;
        generations.set(uri, next);
        snapshots.delete(uri);
        diagnostics.delete(document.uri);
        changed.fire();
        return next;
    }

    function runProcess(
        executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv,
        timeoutMs: number, label: string, allowFailureReport = false
    ): Promise<number> {
        output.appendLine(`\n[${label}]`);
        return new Promise((resolve, reject) => {
            const child = spawn(executable, args, { cwd, env, shell: false, windowsHide: true });
            activeChild = child;
            let timedOut = false;
            const timer = setTimeout(() => { timedOut = true; child.kill(); }, timeoutMs);
            const clean = (): void => {
                clearTimeout(timer);
                if (activeChild === child) activeChild = undefined;
            };
            child.stdout?.on('data', (chunk: Buffer) => output.append(chunk.toString()));
            child.stderr?.on('data', (chunk: Buffer) => output.append(chunk.toString()));
            child.once('error', error => { clean(); reject(error); });
            child.once('close', code => {
                clean();
                if (timedOut) reject(new Error(`${label}: timeout. See Output > Clinical DSL RxNorm.`));
                else if (code === null || (code !== 0 && !allowFailureReport)) reject(new Error(`${label}: exit ${code}. See Output > Clinical DSL RxNorm.`));
                else resolve(code);
            });
        });
    }

    function schedule(document: vscode.TextDocument, manual: boolean): Promise<void> {
        const generation = invalidate(document);
        const version = document.version;
        const originalText = document.getText();
        const current = (): boolean => !disposed && !document.isClosed && !document.isDirty &&
            document.version === version && generations.get(document.uri.toString()) === generation;
        const publish = (state: Snapshot['state']): void => {
            snapshots.set(document.uri.toString(), { version, generation, state });
            changed.fire();
        };
        publish({ kind: 'pending' });
        const task = queue.then(async () => {
            if (!current()) return;
            let temporary: string | undefined;
            try {
                if (!vscode.workspace.isTrusted) throw new Error('Open the lab in a trusted VS Code workspace.');
                const config = configuration(document.uri);
                const scalaRoot = config.get<string>('scalaRoot', '').trim();
                if (!path.isAbsolute(scalaRoot)) throw new Error('Set clinicalDsl.rxnorm.scalaRoot to the absolute Scala project directory.');
                const release = config.get<string>('release', '2026-10-05');
                if (!/^\d{4}-\d{2}-\d{2}$/.test(release)) throw new Error('The RxNorm release must use yyyy-mm-dd.');
                const password = await context.secrets.get(passwordKey(config)) || process.env.PGPASSWORD;
                if (!password) throw new Error('Run Clinical DSL: Set RxNorm PostgreSQL Password first.');
                const toolsRoot = config.get<string>('toolsRoot', '').trim() || path.join(os.homedir(), 'AuroraLab', 'tools');
                const layout = parseJson<{ javaHome: string; nodeHome: string; sbtHome: string }>(
                    await readFile(path.join(toolsRoot, 'layout.json'), 'utf8')
                );
                for (const dir of [layout.javaHome, layout.nodeHome, layout.sbtHome]) {
                    if (typeof dir !== 'string' || !path.isAbsolute(dir)) throw new Error('Invalid tool directory in layout.json.');
                }
                const java = path.join(layout.javaHome, 'bin', process.platform === 'win32' ? 'java.exe' : 'java');
                const node = path.join(layout.nodeHome, process.platform === 'win32' ? 'node.exe' : 'bin/node');
                const launcher = path.join(layout.sbtHome, 'bin', 'sbt-launch.jar');
                const exporter = path.join(scalaRoot, 'bridge', 'export-ast.mjs');
                const langiumRoot = path.resolve(context.extensionPath, '..', '..');
                for (const file of [java, node, launcher, exporter, path.join(scalaRoot, 'build.sbt'),
                    path.join(langiumRoot, 'packages', 'language', 'out', 'index.js')]) await access(file);
                const host = config.get<string>('pgHost', '127.0.0.1');
                if (!['127.0.0.1', 'localhost', '::1'].includes(host)) throw new Error('This lab requires a local PostgreSQL host.');
                const timeout = config.get<number>('timeoutSeconds', 300) * 1000;
                const env: NodeJS.ProcessEnv = {
                    ...process.env,
                    JAVA_HOME: layout.javaHome,
                    PGHOST: host, PGPORT: String(config.get<number>('pgPort', 5432)),
                    PGDATABASE: config.get<string>('pgDatabase', 'scala_testing_lab'),
                    PGUSER: config.get<string>('pgUser', 'scala_lab'), PGPASSWORD: password
                };
                await mkdir(context.globalStorageUri.fsPath, { recursive: true });
                temporary = await mkdtemp(path.join(context.globalStorageUri.fsPath, 'rxnorm-'));
                const input = path.join(temporary, 'ast.json');
                const result = path.join(temporary, 'resolved.json');
                await vscode.window.withProgress({ location: vscode.ProgressLocation.Window, title: 'Clinical DSL: RxNorm' }, async () => {
                    await runProcess(node, [exporter, '--langium-root', langiumRoot, '--input', document.uri.fsPath,
                        '--release', release, '--output', input], scalaRoot, process.env, timeout, 'Langium AST export');
                    const request = parseJson<Request>(await readFile(input, 'utf8'));
                    if (!current()) return;
                    if (request.document.text !== originalText ||
                        vscode.Uri.parse(request.document.uri).toString() !== document.uri.toString()) {
                        throw new Error('The source file changed during AST export. Save it and run again.');
                    }
                    const declarations = checkExportBindings(request, release);
                    const conflictingBinding = request.mentions.find(mention =>
                        mention.productBinding && mention.productBinding.release !== release);
                    if (conflictingBinding?.productBinding) {
                        throw new Error(`Selected product ${conflictingBinding.productBinding.rxcui} uses RxNorm ${conflictingBinding.productBinding.release}, but the configured release is ${release}. Select a product from the configured release or change the configuration.`);
                    }
                    const strict = manual && request.mentions.some(mention => mention.productBinding);
                    const exitCode = await runProcess(java, ['-Xmx2G', '-Dsbt.supershell=false', '-Dsbt.log.noformat=true',
                        '-jar', launcher, `run resolve ${sbtPath(input)} ${sbtPath(result)}${strict ? ' --require-monograph' : ''}`],
                    scalaRoot, env, timeout, 'Scala / PostgreSQL resolve', true);
                    if (!current()) return;
                    const report = checkReport(await readFile(result, 'utf8').catch(error => {
                        if (exitCode !== 0) throw new Error(`Scala / PostgreSQL resolve: exit ${exitCode}. See Output > Clinical DSL RxNorm.`);
                        throw error;
                    }), request, release, strict);
                    if (exitCode !== 0 && !report.resolutions.some(r => monographError(r, strict))) {
                        throw new Error(`Scala / PostgreSQL resolve: exit ${exitCode}. See Output > Clinical DSL RxNorm.`);
                    }
                    // The editor can change while the result file is being read.
                    if (!current()) return;
                    const items: vscode.Diagnostic[] = [];
                    const summaries: string[] = [];
                    output.appendLine(`\n${document.uri.fsPath}\nRelease: ${report.terminologyRelease}; scope: ${report.terminologyScope}`);
                    output.appendLine(`Snapshot: ${report.snapshotFingerprint}`);
                    output.appendLine('Text\tRole\tStatus\tRxCUI\tName\tType');
                    for (const resolution of report.resolutions) {
                        const { mention, status } = resolution;
                        const concept = resolution.selectedProduct ?? resolution.initialConcept;
                        const summary = status === 'resolved' && concept
                            ? `${mention.originalText}: RxCUI ${concept.rxcui} | ${concept.display} | ${concept.tty}`
                            : status === 'unresolved' ? `medication unknown: ${mention.originalText}`
                            : status === 'productNotFound' ? `product not found: ${mention.originalText}`
                            : `${mention.originalText}: ${status}`;
                        const check = resolution.monographValidation;
                        const supplement = check?.status === 'outsideMonograph' ? ' — dose or frequency outside the monograph'
                            : check?.status === 'unverified' ? ' — dose and frequency unverified'
                            : check?.status === 'withinMonograph' ? ' — dose and frequency within the monograph passage' : '';
                        summaries.push(summary + supplement);
                        const range = new vscode.Range(mention.source.start.line, mention.source.start.character,
                            mention.source.end.line, mention.source.end.character);
                        const ingredients = resolution.ingredients.map(i => `${i.concept.display} (${i.concept.rxcui}, ${i.concept.tty})`).join(', ');
                        const message = `${summary}\nRole: ${mention.role}; status: ${status}; release: ${release}` +
                            (ingredients ? `\nIngredients: ${ingredients}` : '') +
                            (resolution.diagnostics.length ? `\n${resolution.diagnostics.join('\n')}` : '');
                        const item = new vscode.Diagnostic(range, message,
                            status === 'resolved' ? vscode.DiagnosticSeverity.Information
                                : ['unresolved', 'productNotFound'].includes(status) ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning);
                        item.source = 'RxNorm / Scala';
                        if (status === 'unresolved') item.code = 'MEDICATION_UNKNOWN';
                        if (status === 'productNotFound') item.code = 'PRODUCT_NOT_FOUND';
                        items.push(item);
                        if (check) {
                            const severity = monographError(resolution, strict) ? vscode.DiagnosticSeverity.Error : vscode.DiagnosticSeverity.Warning;
                            const issues = monographDiagnostics(check, declarations.get(mention.source.start.offset), range, severity);
                            items.push(...issues);
                            for (const issue of issues) output.appendLine(issue.message);
                            if (check.evidence) output.appendLine(`DIN ${check.din}, page ${check.page}. ${check.context}. ${check.evidence}`);
                        }
                        output.appendLine([mention.originalText, mention.role, status, concept?.rxcui ?? '-',
                            concept?.display ?? '-', concept?.tty ?? '-'].join('\t'));
                    }
                    diagnostics.set(document.uri, items);
                    publish({ kind: 'complete', report });
                    const summary = [...new Set(summaries)].slice(0, 3).join('; ') +
                        (summaries.length > 3 ? '; see Output for all medications' : '');
                    const hasError = items.some(item => item.severity === vscode.DiagnosticSeverity.Error);
                    const hasWarning = items.some(item => item.severity === vscode.DiagnosticSeverity.Warning);
                    const show = hasError ? vscode.window.showErrorMessage
                        : hasWarning ? vscode.window.showWarningMessage : vscode.window.showInformationMessage;
                    const scope = manual && !strict ? ' Terminology lookup only. Select an exact product and its Canadian monograph to check dosing.' : '';
                    void show(`RxNorm: ${summary}${scope}`, 'Show details').then(choice => {
                        if (choice) output.show(true);
                    });
                });
            } catch (error: unknown) {
                const message = error instanceof Error ? error.message : String(error);
                output.appendLine(`ERROR: ${message}`);
                if (current()) {
                    publish({ kind: 'failed' });
                    if (manual) output.show(true);
                    void vscode.window.showWarningMessage(`RxNorm: ${message}`);
                }
            } finally {
                if (temporary) await rm(temporary, { recursive: true, force: true }).catch(() => undefined);
            }
        });
        // One sbt process at a time; obsolete queued saves are skipped.
        queue = task.catch(error => output.appendLine(String(error)));
        return queue;
    }

    context.subscriptions.push(output, diagnostics, changed,
        vscode.commands.registerCommand(PASSWORD, async () => {
            const config = configuration(vscode.window.activeTextEditor?.document.uri);
            const password = await vscode.window.showInputBox({
                title: 'RxNorm: local PostgreSQL password', password: true, ignoreFocusOut: true,
                prompt: `Password for ${config.get('pgUser', 'scala_lab')} in ${config.get('pgDatabase', 'scala_testing_lab')}`
            });
            if (!password) return;
            await context.secrets.store(passwordKey(config), password);
            void vscode.window.showInformationMessage('RxNorm PostgreSQL password saved in VS Code SecretStorage.');
        }),
        vscode.commands.registerCommand(RESOLVE, async () => {
            const document = vscode.window.activeTextEditor?.document;
            if (!document || document.uri.scheme !== 'file' || document.languageId !== 'clinical-dsl') {
                void vscode.window.showWarningMessage('Open a saved .clinical file first.');
                return;
            }
            if (document.isDirty) {
                void vscode.window.showWarningMessage('Save the .clinical file before resolving medications.');
                return;
            }
            await schedule(document, true);
        }),
        vscode.workspace.onDidSaveTextDocument(document => {
            if (document.uri.scheme === 'file' && document.languageId === 'clinical-dsl' &&
                configuration(document.uri).get<boolean>('onSave', true)) void schedule(document, false);
        }),
        vscode.workspace.onDidChangeTextDocument(event => {
            if (event.contentChanges.length) invalidate(event.document);
        }),
        vscode.workspace.onDidCloseTextDocument(document => { invalidate(document); }),
        vscode.workspace.onDidChangeConfiguration(event => {
            if (event.affectsConfiguration(CONFIG)) {
                diagnostics.clear();
                snapshots.clear();
                for (const key of generations.keys()) generations.set(key, (generations.get(key) ?? 0) + 1);
                changed.fire();
            }
        }),
        new vscode.Disposable(() => { disposed = true; activeChild?.kill(); })
    );

    return {
        onDidChange: changed.event,
        getPreview(document, planName) {
            const uri = document.uri.toString();
            const snapshot = snapshots.get(uri);
            if (disposed || document.isClosed || document.isDirty || !snapshot ||
                snapshot.version !== document.version || snapshot.generation !== generations.get(uri)) {
                return { kind: 'notChecked' };
            }
            if (snapshot.state.kind !== 'complete') return snapshot.state;
            const report = snapshot.state.report;
            const resolutions = report.resolutions.filter(r => r.mention.orderId === planName);
            if (resolutions.length !== 1) return { kind: 'notChecked' };
            return { kind: 'complete', report, resolution: resolutions[0] };
        }
    };
}
