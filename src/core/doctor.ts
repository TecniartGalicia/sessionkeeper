import * as fs from 'fs';
import type { Breathe } from './breathe';
import { isMemory, MAIN_REL } from './discover';
import { readRange } from './hash';
import { msg, t } from './i18n';
import { claudeHome, type Env } from './paths';
import { DEFAULT_CLEANUP_DAYS, DISABLE_CLEANUP_DAYS, type RetentionSetting } from './retention';
import { pastRetention, type Watched } from './risk';
import { formatBytes, needsBackup } from './status';

export type FindingLevel = 'info' | 'warn' | 'risk';

export interface Finding {
  readonly level: FindingLevel;
  readonly title: string;
  readonly detail: string;
}

export interface DoctorInput {
  readonly env: Env;
  readonly views: readonly Watched[];
  readonly vaultBytes: number;
  readonly retention: RetentionSetting;
  readonly now: number;
  readonly homeOverride?: string;
  readonly breathe?: Breathe;
}

const LEVEL_LABEL: Record<FindingLevel, string> = {
  risk: msg('At risk'),
  warn: msg('Worth a look'),
  info: msg('For your information'),
};

/** Una sesión que se está escribiendo acaba a medias por definición: no es un hallazgo. */
const IN_PROGRESS_MS = 10 * 60 * 1000;

/** Última línea del fichero: ¿está completa? Solo lectura, y solo de la cola. */
export function tailIsComplete(file: string): boolean {
  try {
    const size = fs.statSync(file).size;
    if (size === 0) {
      return false;
    }
    const from = Math.max(0, size - 65536);
    const tail = readRange(file, from, Math.min(65536, size)).toString('utf8');
    const lines = tail.split('\n').filter((l) => l.trim());
    const last = lines[lines.length - 1];
    if (!last) {
      return false;
    }
    if (lines.length === 1 && from > 0) {
      // Una última línea más larga que la ventana: no se ve dónde empieza, así que basta con
      // que termine como termina un objeto.
      return last.trimEnd().endsWith('}');
    }
    JSON.parse(last);
    return true;
  } catch {
    return false;
  }
}

export async function runDoctor(input: DoctorInput): Promise<{ findings: Finding[]; markdown: string }> {
  const { env, views, retention, now } = input;
  const findings: Finding[] = [];

  const sessions = views.filter((v) => !isMemory(v.session));
  const onDisk = sessions.filter((v) => v.session.origin === 'disk');
  const memories = views.filter((v) => isMemory(v.session));

  const days = retention.days ?? DEFAULT_CLEANUP_DAYS;
  const overdue = pastRetention(views, retention, now);
  const unprotected = overdue.filter((v) => needsBackup(v.status));
  const counts = t('Sessions older than that: {0}. Without an up-to-date copy: {1}.', overdue.length, unprotected.length);

  if (days >= DISABLE_CLEANUP_DAYS) {
    findings.push({
      level: 'info',
      title: t('Retention: {0} days ({1})', days, retention.source),
      detail: t('Automatic cleanup is effectively off.'),
    });
  } else if (retention.source === 'default') {
    findings.push({
      level: unprotected.length ? 'risk' : 'warn',
      title: t('Retention at its default value ({0} days)', DEFAULT_CLEANUP_DAYS),
      detail: `${t('Nobody has set `cleanupPeriodDays`, so the default applies. When cleanup is active, Claude Code deletes sessions older than that on startup, with no warning and no recycle bin.')} ${counts}`,
    });
  } else {
    findings.push({
      level: unprotected.length ? 'risk' : 'warn',
      title: t('Retention: {0} days ({1})', days, retention.source),
      detail: counts,
    });
  }

  const pending = onDisk.filter((v) => needsBackup(v.status));
  if (pending.length) {
    findings.push({
      level: 'warn',
      title: t('Sessions without an up-to-date copy: {0}', pending.length),
      detail: t('Never copied: {0}.', pending.filter((v) => v.status.state === 'new').length),
    });
  }

  const orphans = sessions.filter((v) => v.status.state === 'orphan');
  if (orphans.length) {
    findings.push({
      level: 'info',
      title: t('Sessions that now exist only in the vault: {0}', orphans.length),
      detail: t('Their original is gone from the disk. The copy is all that is left, and it can be restored.'),
    });
  }

  let lost = 0;
  let affected = 0;
  for (const { session } of onDisk) {
    const gone = session.parts.filter((p) => p.gone).length;
    lost += gone;
    affected += gone ? 1 : 0;
  }
  if (lost) {
    findings.push({
      level: 'info',
      title: t('Sessions that have lost files since they were copied: {0}', affected),
      detail: t('Subagent or tool files no longer on disk: {0}. Restoring the session puts them back.', lost),
    });
  }

  let broken = 0;
  for (const { session } of onDisk) {
    await input.breathe?.();
    const main = session.parts.find((p) => p.rel === MAIN_REL);
    if (main && now - main.mtimeMs > IN_PROGRESS_MS && !tailIsComplete(main.path)) {
      broken++;
    }
  }
  if (broken) {
    findings.push({
      level: 'warn',
      title: t('Sessions ending in an incomplete line: {0}', broken),
      detail: t('Nothing has been written there for a while, so the file was probably cut short.'),
    });
  }

  if (memories.length) {
    const missing = memories.filter((v) => needsBackup(v.status)).length;
    findings.push({
      level: missing ? 'warn' : 'info',
      title: t('Projects with memory: {0}', memories.length),
      detail: missing
        ? t('With changes that are not in the vault yet: {0}.', missing)
        : t('All of it is copied. Cleanup does not touch it, but nothing else keeps a copy either.'),
    });
  }

  const totalBytes = onDisk.reduce((n, v) => n + v.session.totalBytes, 0);
  const heavy = onDisk.filter((v) => v.session.totalBytes > 50 * 1024 * 1024).length;
  findings.push({
    level: 'info',
    title: t('Sessions on disk: {0} ({1})', onDisk.length, formatBytes(totalBytes)),
    detail: t('Over 50 MB: {0}. The vault takes up {1}.', heavy, formatBytes(input.vaultBytes)),
  });

  const markdown = [
    `# ${t('SessionKeeper: what is at risk')}`,
    '',
    `_${new Date(now).toISOString()} · ${claudeHome(env, input.homeOverride)}_`,
    '',
    ...findings.flatMap((f) => [`## ${f.title}`, '', `**${t(LEVEL_LABEL[f.level])}.** ${f.detail}`, '']),
    '---',
    '',
    t('This report **changes nothing**. Anything that writes (restoring) asks first and saves what was there.'),
    '',
    t('About retention: Claude Code **pauses** its cleanup when it cannot tell the period for sure, so "at risk" means *if cleanup is active*, not that it will certainly happen.'),
    '',
  ].join('\n');

  return { findings, markdown };
}
