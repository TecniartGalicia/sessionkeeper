import * as vscode from 'vscode';
import { l10n } from 'vscode';
import type { Keeper, SessionView } from '../service/keeper';
import type { SessionsProvider } from './sessionsView';

/** El arranque es de la ventana, no nuestro: se mira cuando ya ha pasado el apuro. */
const STARTUP_DELAY_MS = 30_000;
const CHECK_EVERY_MS = 12 * 60 * 60 * 1000;
const LAST_NOTICE = 'risk.lastNoticeDay';

/**
 * Avisa de que hay sesiones sin copia a punto de entrar en la limpieza automática.
 *
 * Es gratuito y es la mitad de lo que el producto promete: quien instala esto y se olvida es
 * justo quien pierde la sesión al cabo de un mes. Un elemento en la barra de estado solo cuando
 * hay algo en riesgo, y como mucho un aviso al día.
 */
export class RiskMonitor implements vscode.Disposable {
  private item: vscode.StatusBarItem | undefined;
  private readonly first: NodeJS.Timeout;
  private readonly timer: NodeJS.Timeout;
  private readonly subscriptions: vscode.Disposable[];

  constructor(
    private readonly state: vscode.Memento,
    private readonly keeper: () => Keeper,
    provider: SessionsProvider,
    /** Con la vigilancia en marcha el aviso sobra: ya las está copiando. */
    private readonly isWatching: () => boolean,
    log: (message: string) => void,
  ) {
    const check = (): void => {
      if (enabled() && !isWatching()) {
        provider.refresh().catch((err) => log(`ERROR risk check: ${err instanceof Error ? err.message : String(err)}`));
      }
    };
    const delay = vscode.workspace.getConfiguration('sessionkeeper').get<number>('internal.riskDelayMs');
    this.first = setTimeout(check, delay || STARTUP_DELAY_MS);
    this.timer = setInterval(check, CHECK_EVERY_MS);
    this.subscriptions = [
      provider.onDidLoadAll((views) => void this.update(views)),
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (e.affectsConfiguration('sessionkeeper.warnBeforeCleanup')) {
          void this.update(provider.all);
        }
      }),
    ];
  }

  private async update(views: readonly SessionView[]): Promise<void> {
    const count = enabled() ? this.keeper().expiringWithoutCopy(views).length : 0;
    if (!count) {
      this.item?.hide();
      return;
    }

    this.item ??= vscode.window.createStatusBarItem('sessionkeeper.risk', vscode.StatusBarAlignment.Right, 50);
    this.item.name = 'SessionKeeper';
    this.item.text = `$(archive) ${l10n.t('Sessions at risk: {0}', count)}`;
    this.item.tooltip = l10n.t('Claude Code may delete them in the next few days and they have no up-to-date copy. Click to back up everything.');
    this.item.command = 'sessionkeeper.backupAll';
    this.item.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
    this.item.show();

    const today = new Date().toISOString().slice(0, 10);
    if (this.isWatching() || this.state.get<string>(LAST_NOTICE) === today) {
      return;
    }
    await this.state.update(LAST_NOTICE, today);
    const backUp = l10n.t('Back up now');
    const never = l10n.t("Don't warn me");
    const choice = await vscode.window.showWarningMessage(
      l10n.t('Claude Code sessions about to pass the cleanup period without an up-to-date copy: {0}.', count),
      backUp,
      never,
    );
    if (choice === backUp) {
      await vscode.commands.executeCommand('sessionkeeper.backupAll');
    } else if (choice === never) {
      await vscode.workspace
        .getConfiguration('sessionkeeper')
        .update('warnBeforeCleanup', false, vscode.ConfigurationTarget.Global);
    }
  }

  dispose(): void {
    clearTimeout(this.first);
    clearInterval(this.timer);
    this.item?.dispose();
    for (const s of this.subscriptions) {
      s.dispose();
    }
  }
}

function enabled(): boolean {
  return vscode.workspace.getConfiguration('sessionkeeper').get<boolean>('warnBeforeCleanup', true);
}
