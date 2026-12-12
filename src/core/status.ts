import * as fs from 'fs';
import * as path from 'path';
import { isUnchanged, planPart } from './backup';
import type { Breathe } from './breathe';
import { isMemory, MAIN_REL, type DiscoveredSession } from './discover';
import { readMetaCached, readStateCached } from './stateCache';
import { latestGeneration, partDir, sessionDir, statePath, type SessionMeta } from './vault';

export type BackupState =
  /** Nunca se ha copiado. */
  | 'new'
  /** Copiada y sin cambios desde entonces. */
  | 'backed-up'
  /** Copiada, pero ha crecido desde la última vez. */
  | 'pending'
  /** El original ya no está en disco: la copia es lo único que queda. */
  | 'orphan';

export interface SessionStatus {
  readonly state: BackupState;
  readonly pendingBytes: number;
  readonly copiedBytes: number;
  readonly lastBackupAt?: string;
  readonly generations: number;
}

export function needsBackup(status: SessionStatus): boolean {
  return status.state === 'new' || status.state === 'pending';
}

/**
 * Último estado calculado de cada sesión. Toda copia reescribe `meta.json`, así que si ni el
 * original ni ese fichero han cambiado, el estado tampoco: con sesiones de mil partes es la
 * diferencia entre un `stat` y varios miles en cada refresco.
 */
const statusCache = new Map<string, { signature: string; status: SessionStatus }>();

function signatureOf(session: DiscoveredSession, metaFile: string): string {
  let meta = 'none';
  try {
    const st = fs.statSync(metaFile);
    meta = `${st.mtimeMs}:${st.size}:${st.ino}`;
  } catch {
    /* sin copia todavía */
  }
  let bytes = 0;
  let times = 0;
  let gone = 0;
  for (const part of session.parts) {
    bytes += part.size;
    times += part.mtimeMs;
    gone += part.gone ? 1 : 0;
  }
  return [meta, session.parts.length, bytes, times, gone].join('|');
}

/** Compara lo descubierto con lo copiado. Los tamaños y fechas son los del descubrimiento. */
export async function sessionStatus(
  vaultRoot: string,
  session: DiscoveredSession,
  breathe?: Breathe,
): Promise<SessionStatus> {
  const dir = sessionDir(vaultRoot, session);
  const metaFile = path.join(dir, 'meta.json');
  const signature = signatureOf(session, metaFile);
  const hit = statusCache.get(dir);
  if (hit?.signature === signature) {
    return hit.status;
  }
  const status = await compute(vaultRoot, session, metaFile, breathe);
  statusCache.set(dir, { signature, status });
  return status;
}

async function compute(
  vaultRoot: string,
  session: DiscoveredSession,
  metaFile: string,
  breathe?: Breathe,
): Promise<SessionStatus> {
  let meta: Readonly<SessionMeta> | undefined;
  try {
    meta = readMetaCached(metaFile);
  } catch {
    meta = undefined; // ilegible: la próxima copia la reescribe
  }

  const memory = isMemory(session);
  let pending = 0;
  let copied = 0;
  let generations = 0;
  let anyState = false;

  for (const part of session.parts) {
    await breathe?.();
    const base = partDir(vaultRoot, session, part.rel);
    const gen = latestGeneration(base);
    const state = gen > 0 ? readStateCached(statePath(base, gen)) : undefined;
    if (memory || part.rel === MAIN_REL) {
      generations = Math.max(generations, gen);
    }
    if (state) {
      anyState = true;
      copied += state.copiedBytes;
    }
    if (part.gone || (state && isUnchanged(part, state))) {
      continue;
    }
    // Aquí ya hay que leer las puntas del fichero: o ha cambiado, o no consta cuándo se comprobó.
    const plan = planPart(part.path, part.rel, state);
    if (plan.action === 'append' || plan.action === 'new-generation') {
      pending += plan.pending;
    }
  }

  const orphan = memory
    ? session.parts.every((p) => p.gone)
    : session.parts.some((p) => p.rel === MAIN_REL && p.gone);
  const base = { copiedBytes: copied, lastBackupAt: meta?.lastBackupAt, generations };
  if (orphan) {
    return { ...base, state: 'orphan', pendingBytes: 0 };
  }
  if (!anyState && !meta) {
    return { ...base, state: 'new', pendingBytes: pending };
  }
  return { ...base, state: pending > 0 ? 'pending' : 'backed-up', pendingBytes: pending };
}

export function formatBytes(n: number): string {
  if (n < 1024) {
    return `${n} B`;
  }
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = n / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i++;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[i]}`;
}
