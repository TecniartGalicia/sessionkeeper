import * as path from 'path';
import * as vscode from 'vscode';
import { l10n } from 'vscode';
import { currentEnv, setLogChannel } from './vscode/env';
import { isMemory } from './core/discover';
import { setTranslator } from './core/i18n';
import {
  claudeDesktopSessionsDir,
  claudeHome,
  claudeProjectsDir,
  codexSessionsDir,
} from './core/paths';
import type { RestorePlan } from './core/restore';
import { formatBytes, needsBackup } from './core/status';
import { Keeper, type SessionView } from './service/keeper';
import { displayTitle, formatDate, projectsOf, SessionsProvider, type Node } from './view/sessionsView';
import { secretsNotice, warnIfStopped } from './view/outcome';
import { Reports } from './view/reports';
import { RiskMonitor } from './view/riskMonitor';
import { ProFeatures } from './pro/features';
import { isPro } from './pro/licenseService';

let output: vscode.OutputChannel | undefined;

function log(message: string): void {
  output?.appendLine(`${new Date().toISOString()} ${message}`);
}

let proFeatures: ProFeatures | undefined;

const GB = 1024 * 1024 * 1024;
/** Cuántos ficheros se nombran en el diálogo de restaurar. */
const MAX_NAMES = 12;

function keeper(): Keeper {
  const config = vscode.workspace.getConfiguration('sessionkeeper');
  // Solo cuenta si alguien lo ha puesto: si no, manda el tope del manifiesto del almacén, que
  // en versiones anteriores era el único sitio donde se podía cambiar.
  const maxGb = config.inspect<number>('maxVaultSizeGB')?.globalValue;
  return new Keeper({
    env: currentEnv(),
    vaultPath: config.get<string>('vaultPath')?.trim() || undefined,
    claudeHome: config.get<string>('claudeHome')?.trim() || undefined,
    // Codex es el segundo origen y forma parte de Pro; sin licencia se ignora el ajuste,
    // pero no se toca (si la licencia vuelve, vuelve solo).
    includeCodex: (config.get<boolean>('includeCodex') ?? false) && (proFeatures?.pro ?? false),
    maxVaultBytes: typeof maxGb === 'number' ? Math.max(0, maxGb) * GB : undefined,
  });
}

function fail(name: string, err: unknown): void {
  const message = err instanceof Error ? err.message : String(err);
  log(`ERROR ${name}: ${message}`);
  void vscode.window.showErrorMessage(l10n.t('SessionKeeper: {0}', message));
}

function wrap(name: string, fn: (...args: never[]) => Promise<void> | void) {
  return async (...args: never[]): Promise<void> => {
    try {
      await fn(...args);
    } catch (err) {
      fail(name, err);
    }
  };
}

/**
 * Se activa al terminar de arrancar VS Code, no al abrir la vista: la vigilancia continua que
 * solo empieza cuando alguien se acuerda de abrir un panel no es continua. Por eso aquí no se
 * toca el disco: el árbol se carga cuando se ve y el aviso de riesgo espera a que haya calma.
 */
export function activate(context: vscode.ExtensionContext): void {
  setTranslator((message, ...args) => l10n.t(message, ...args));
  output = vscode.window.createOutputChannel('SessionKeeper');
  setLogChannel(output);
  context.subscriptions.push(output);

  const provider = new SessionsProvider(keeper, log);
  const tree = vscode.window.createTreeView('sessionkeeper.sessions', { treeDataProvider: provider });
  const reports = new Reports();
  let stale = false;
  const refreshInBackground = (request = {}): void => {
    if (!tree.visible) {
      stale = true; // nadie lo está mirando: ya se pondrá al día al abrirlo
      return;
    }
    provider.refresh(request).catch((err) => log(`ERROR refresh: ${String(err)}`));
  };

  context.subscriptions.push(
    provider,
    tree,
    reports,
    tree.onDidChangeVisibility(({ visible }) => {
      if (visible && stale) {
        stale = false;
        refreshInBackground();
      }
    }),
    vscode.commands.registerCommand('sessionkeeper.refresh', wrap('refresh', () => provider.refresh())),
    vscode.commands.registerCommand('sessionkeeper.backupAll', wrap('backupAll', () => backupAll(provider))),
    vscode.commands.registerCommand('sessionkeeper.backupSession', wrap('backupSession', (node: Node) => backupOne(provider, node))),
    vscode.commands.registerCommand('sessionkeeper.restoreSession', wrap('restoreSession', (node: Node) => restore(provider, node))),
    vscode.commands.registerCommand('sessionkeeper.exportSession', wrap('exportSession', (node: Node) => exportOne(provider, node))),
    vscode.commands.registerCommand('sessionkeeper.doctor', wrap('doctor', () => doctor(provider, reports))),
    vscode.commands.registerCommand('sessionkeeper.openVault', wrap('openVault', () => openVault())),
    vscode.commands.registerCommand('sessionkeeper.showStorage', wrap('showStorage', () => showStorage(reports))),
    vscode.commands.registerCommand('sessionkeeper.showLog', () => output?.show(true)),
  );

  proFeatures = new ProFeatures(context, keeper, refreshInBackground, refreshInBackground);
  context.subscriptions.push(
    proFeatures,
    ...proFeatures.register(),
    new RiskMonitor(context.globalState, keeper, provider, () => proFeatures?.watching ?? false, log),
  );

  // Estos dos avisos esperan a que se abra la vista: la extensión arranca ahora en todas las
  // ventanas, y repetirlos en cada una sería publicidad.
  let greeted = false;
  const greet = (): void => {
    if (!tree.visible || greeted) {
      return;
    }
    greeted = true;
    warnAboutRemote();
    void isPro(context).then((pro) => {
      const wantsCodex = vscode.workspace.getConfiguration('sessionkeeper').get<boolean>('includeCodex', false);
      if (wantsCodex && !pro) {
        void offerCodex();
      }
    });
  };
  context.subscriptions.push(tree.onDidChangeVisibility(greet));
  greet();
  log('activated');
}

function offerCodex(): Promise<void> {
  return ProFeatures.upsell(l10n.t('Backing up Codex sessions'));
}

/**
 * En una ventana remota (WSL, contenedor, SSH) la extensión corre en el remoto: ve el
 * `~/.claude` de ese lado y guardaría el almacén en un sistema de ficheros que puede
 * desaparecer al reconstruir el contenedor. Copia de seguridad que se borra sola.
 */
function warnAboutRemote(): void {
  const remote = vscode.env.remoteName;
  if (!remote) {
    return;
  }
  const configured = vscode.workspace.getConfiguration('sessionkeeper').get<string>('vaultPath')?.trim();
  if (configured) {
    return;
  }
  void vscode.window.showWarningMessage(
    l10n.t('This is a {0} window: SessionKeeper sees the remote sessions and would store the vault there, where it may not survive. Set "sessionkeeper.vaultPath" to a folder that persists.', remote),
  );
}

/** La exportación sí es un documento nuevo: se hace para guardarla o copiar de ella. */
async function openMarkdown(content: string): Promise<void> {
  const doc = await vscode.workspace.openTextDocument({ content, language: 'markdown' });
  await vscode.window.showTextDocument(doc, { preview: true });
}

function withProgress<T>(title: string, work: () => Promise<T>): Thenable<T> {
  return vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title }, work);
}

async function backupAll(provider: SessionsProvider): Promise<void> {
  await vscode.window.withProgress({ location: { viewId: 'sessionkeeper.sessions' } }, () => provider.refresh());
  const pending = provider.sessionsNeedingBackup();
  if (!pending.length) {
    if (provider.all.some((v) => needsBackup(v.status))) {
      await offerCodex(); // lo único que falta es de Codex, y sin licencia no se copia
      return;
    }
    void vscode.window.showInformationMessage(l10n.t('Everything is already backed up.'));
    return;
  }
  await backup(provider, pending);
}

async function backup(provider: SessionsProvider, sessions: SessionView['session'][]): Promise<void> {
  const outcome = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: l10n.t('SessionKeeper: backing up'), cancellable: true },
    (progress, token) => {
      let reported = 0;
      return keeper().backup(sessions, {
        isCancelled: () => token.isCancellationRequested,
        onProgress: ({ done, total, session, bytes }) => {
          progress.report({
            message: l10n.t('{0} of {1} · {2} · {3}', done + 1, total, formatBytes(bytes), displayTitle(session)),
            increment: ((done - reported) * 100) / total,
          });
          reported = done;
        },
      });
    },
  );

  log(`backup: ${outcome.sessions} sessions, ${formatBytes(outcome.bytesCopied)}${outcome.stopped ? ` (stopped: ${outcome.stopped})` : ''}`);
  for (const rotation of outcome.rotated) {
    log(`new version: ${rotation}`);
  }
  for (const failure of outcome.errors) {
    log(`ERROR backup: ${failure}`);
  }
  await provider.refresh();

  void warnIfStopped(outcome);
  if (outcome.errors.length) {
    const showLog = l10n.t('Show log');
    void vscode.window
      .showWarningMessage(l10n.t('Files that could not be copied: {0} — see the log', outcome.errors.length), showLog)
      .then((choice) => choice && output?.show(true));
  }

  const parts = [
    outcome.stopped === 'cancelled'
      ? l10n.t('Cancelled: {0} of {1} sessions backed up ({2})', outcome.sessions, sessions.length, formatBytes(outcome.bytesCopied))
      : l10n.t('Sessions backed up: {0} ({1})', outcome.sessions, formatBytes(outcome.bytesCopied)),
  ];
  if (outcome.rotated.length) {
    parts.push(l10n.t('rewritten on disk, with a new version: {0}', outcome.rotated.length));
  }
  const secrets = secretsNotice(outcome);
  if (secrets) {
    parts.push(secrets);
  }
  void vscode.window.showInformationMessage(parts.join(' · '));
}

async function backupOne(provider: SessionsProvider, node: Node | undefined): Promise<void> {
  if (node?.kind === 'session') {
    if (node.view.session.provider === 'codex' && !keeper().includesCodex) {
      await offerCodex();
      return;
    }
    await backup(provider, [node.view.session]);
    return;
  }
  await backupAll(provider);
}

/** La sesión del menú o, si el comando viene de la paleta, la que se elija por su título. */
async function pickSession(
  provider: SessionsProvider,
  node: Node | undefined,
  title: string,
  accepts: (view: SessionView) => boolean,
): Promise<SessionView | undefined> {
  if (node?.kind === 'session') {
    return node.view;
  }
  const load = async (): Promise<(vscode.QuickPickItem & { view: SessionView })[]> => {
    await provider.refresh();
    return projectsOf(provider.all).flatMap((project) =>
      project.children.filter(accepts).map((view) => ({
        label: displayTitle(view.session),
        description: project.label,
        detail: `${formatDate(view.session.lastModified)} · ${formatBytes(view.session.totalBytes)}`,
        view,
      })),
    );
  };
  const picked = await vscode.window.showQuickPick(load(), { title, matchOnDescription: true });
  return picked?.view;
}

async function restore(provider: SessionsProvider, node: Node | undefined): Promise<void> {
  const view = await pickSession(provider, node, l10n.t('Which session do you want to restore?'), (v) => v.status.copiedBytes > 0);
  if (!view) {
    return;
  }
  const { session } = view;
  const k = keeper();

  if (k.isLive(session)) {
    void vscode.window.showWarningMessage(
      l10n.t('That session is running right now. Close it before restoring — writing over a live transcript loses whatever the agent writes next.'),
    );
    return;
  }

  const mainGeneration = await pickVersion(k, view);
  if (mainGeneration === 'cancelled') {
    return;
  }

  const plans = await withProgress(l10n.t('SessionKeeper: checking the copy'), () => k.planRestore(session, { mainGeneration }));
  const toWrite = plans.filter((p) => !p.identical);
  if (!toWrite.length) {
    await offerResume(session, l10n.t('What is on disk already matches the copy: there is nothing to restore.'));
    return;
  }

  const overwrite = await confirmRestore(session, plans, toWrite);
  if (overwrite === undefined) {
    return;
  }

  const results = await withProgress(l10n.t('SessionKeeper: restoring'), () => k.restore(session, { mainGeneration, overwrite }));
  for (const r of results) {
    log(`restore: ${r.rel} → ${r.target}${r.backedUpTo ? ` (previous: ${r.backedUpTo})` : ''}`);
  }
  await provider.refresh();

  const done = l10n.t('Files restored: {0}.', results.length);
  if (results.some((r) => r.mode === 'sidecar')) {
    void vscode.window.showInformationMessage(`${done} ${l10n.t('They are next to the originals, with ".restored" in the name.')}`);
    return;
  }
  const saved = results.some((r) => r.backedUpTo) ? ` ${l10n.t('What was there before is saved in the vault.')}` : '';
  await offerResume(session, done + saved);
}

/** Qué versión de la transcripción, si hay más de una. `undefined` es la última. */
async function pickVersion(k: Keeper, { session }: SessionView): Promise<number | undefined | 'cancelled'> {
  const versions = k.versions(session);
  if (versions.length < 2) {
    return undefined;
  }
  const items = versions.map((v, i) => ({
    label: i === 0 ? l10n.t('Latest version') : l10n.t('Version {0}', v.generation),
    description: `${formatDate(Date.parse(v.updatedAt), true)} · ${formatBytes(v.bytes)}`,
    generation: v.generation,
  }));
  const picked = await vscode.window.showQuickPick(items, {
    title: l10n.t('This session was rewritten on disk at some point. Which version do you want?'),
  });
  return picked ? picked.generation : 'cancelled';
}

/** `true` = encima del original, `false` = al lado, `undefined` = no hacer nada. */
async function confirmRestore(
  session: SessionView['session'],
  plans: readonly RestorePlan[],
  toWrite: readonly RestorePlan[],
): Promise<boolean | undefined> {
  const clashes = toWrite.filter((p) => p.exists).length;
  const main = plans.find((p) => p.rel === 'main.jsonl') ?? plans[0];
  const detail = [
    l10n.t('Files to write: {0} ({1}).', toWrite.length, formatBytes(toWrite.reduce((n, p) => n + p.bytes, 0))),
    ...(plans.length > toWrite.length
      ? [l10n.t('Already the same on disk, will not be touched: {0}.', plans.length - toWrite.length)]
      : []),
    l10n.t('Folder: {0}', path.dirname(main.target)),
  ];
  const outdated = toWrite.filter((p) => p.outdated).length;
  if (outdated) {
    detail.push(l10n.t('Files whose newest copy is damaged or unfinished: {0}. An earlier one will be restored.', outdated));
  }
  if (isMemory(session)) {
    // Una nota que falta puede haberse borrado a propósito: que se vea cuáles van a volver.
    const names = toWrite.map((p) => (p.exists ? p.rel : l10n.t('{0} (no longer on disk)', p.rel)));
    detail.push('', ...names.slice(0, MAX_NAMES), ...(names.length > MAX_NAMES ? ['…'] : []));
  }
  const restoreLabel = l10n.t('Restore');
  const overwriteLabel = l10n.t('Overwrite the original');
  const sidecarLabel = l10n.t('Write next to it (.restored)');
  if (clashes) {
    detail.push(
      '',
      l10n.t('Files there now with different contents: {0}. If you overwrite them, what is there is saved in the vault first. Copies written next to them are only for reading: Claude Code will not open them.', clashes),
    );
  }
  const choice = await vscode.window.showWarningMessage(
    l10n.t('Restore "{0}"?', displayTitle(session)),
    { modal: true, detail: detail.join('\n') },
    ...(clashes ? [overwriteLabel, sidecarLabel] : [restoreLabel]),
  );
  return choice === undefined ? undefined : choice !== sidecarLabel;
}

async function offerResume(session: SessionView['session'], message: string): Promise<void> {
  if (isMemory(session) || session.provider !== 'claude-code') {
    void vscode.window.showInformationMessage(message);
    return;
  }
  const copy = l10n.t('Copy resume command');
  const where = session.cwd ? ` ${l10n.t('To go on with it, resume it from {0}.', session.cwd)}` : '';
  const choice = await vscode.window.showInformationMessage(message + where, copy);
  if (choice === copy) {
    await vscode.env.clipboard.writeText(`claude --resume ${session.sessionId}`);
  }
}

async function exportOne(provider: SessionsProvider, node: Node | undefined): Promise<void> {
  const view = await pickSession(provider, node, l10n.t('Which session do you want to export?'), (v) => !isMemory(v.session));
  if (!view) {
    return;
  }
  const result = await withProgress(l10n.t('SessionKeeper: exporting'), () => keeper().export(view.session, displayTitle(view.session)));
  await openMarkdown(result.markdown);
  if (result.secrets.length) {
    void vscode.window.showWarningMessage(
      l10n.t('Credentials were replaced in the export: {0}', result.secrets.map((s) => s.label).join(', ')),
    );
  }
}

async function doctor(provider: SessionsProvider, reports: Reports): Promise<void> {
  const report = await withProgress(l10n.t('SessionKeeper: checking'), async () => {
    await provider.refresh();
    return keeper().doctor(provider.all);
  });
  await reports.show('Doctor', report.markdown);
}

async function openVault(): Promise<void> {
  await vscode.env.openExternal(vscode.Uri.file(keeper().vaultRoot));
}

async function showStorage(reports: Reports): Promise<void> {
  const env = currentEnv();
  const config = vscode.workspace.getConfiguration('sessionkeeper');
  const homeOverride = config.get<string>('claudeHome')?.trim() || undefined;
  const k = keeper();

  await reports.show(
    'Storage',
    [
      `# ${l10n.t('Storage locations')}`,
      '',
      `- Claude Code: \`${claudeProjectsDir(env, homeOverride)}\``,
      `- Claude Code (${l10n.t('config')}): \`${claudeHome(env, homeOverride)}\``,
      `- Claude ${l10n.t('desktop app')}: \`${claudeDesktopSessionsDir(env) ?? '—'}\``,
      `- Codex: \`${codexSessionsDir(env)}\``,
      `- ${l10n.t('Vault')}: \`${k.vaultRoot}\` (${formatBytes(await k.vaultBytes())})`,
      '',
      l10n.t('SessionKeeper only reads the folders above. It only writes inside the vault, unless you ask it to restore a session.'),
    ].join('\n'),
  );
}

export function deactivate(): void {
  proFeatures?.dispose();
  proFeatures = undefined;
  output = undefined;
}
