import * as vscode from 'vscode';
import { l10n } from 'vscode';
import type { BackupOutcome } from '../service/keeper';

/** Avisa si la copia se paró por falta de sitio. Igual para la manual y para la continua. */
export async function warnIfStopped(outcome: BackupOutcome): Promise<void> {
  if (outcome.stopped === 'budget') {
    const settings = l10n.t('Open settings');
    const choice = await vscode.window.showWarningMessage(
      l10n.t('The vault has reached its size limit: nothing was deleted, but some sessions were not copied. Raise "sessionkeeper.maxVaultSizeGB" to go on.'),
      settings,
    );
    if (choice) {
      await vscode.commands.executeCommand('workbench.action.openSettings', 'sessionkeeper.maxVaultSizeGB');
    }
  } else if (outcome.stopped === 'disk') {
    void vscode.window.showWarningMessage(
      l10n.t('There is less than 1 GB free where the vault lives: nothing was deleted, but some sessions were not copied. Free some space or move the vault.'),
    );
  } else if (outcome.stopped === 'lock') {
    void vscode.window.showWarningMessage(
      l10n.t('Another window took over the vault, so this backup stopped. What was copied is kept: back up again to finish.'),
    );
  }
}

export function secretsNotice(outcome: BackupOutcome): string | undefined {
  return outcome.secrets.length
    ? l10n.t(
        'credentials detected in the transcripts ({0}) — keep the vault private',
        outcome.secrets.map((s) => s.label).join(', '),
      )
    : undefined;
}
