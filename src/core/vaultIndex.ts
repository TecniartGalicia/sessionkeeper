import * as fs from 'fs';
import * as path from 'path';
import type { Breathe } from './breathe';
import { kindOf, isMemory, sessionKey, type DiscoveredSession, type Provider, type SessionPart } from './discover';
import { readMetaCached, readStateCached } from './stateCache';
import { latestGeneration, partDirName, sessionDir, statePath, type SessionMeta } from './vault';

/**
 * Enumera lo que hay **en el almacén**, no en el disco del usuario.
 *
 * Sin esto, el día que la retención se lleva una sesión, esa sesión desaparece también de
 * la extensión: no se puede restaurar, no se puede exportar y el diagnóstico no la nombra
 * — justo el caso para el que existe el producto. La lista final es la unión de lo que hay
 * en el origen y lo que hay aquí.
 */
export interface VaultEntry {
  readonly dir: string;
  readonly meta: Readonly<SessionMeta>;
}

/** Las copias que hay, leyendo solo su ficha: los trozos no se tocan hasta que hacen falta. */
export async function listVault(vaultRoot: string, breathe?: Breathe): Promise<VaultEntry[]> {
  const out: VaultEntry[] = [];
  for (const provider of ['claude-code', 'codex'] as const) {
    const providerDir = path.join(vaultRoot, provider);
    for (const project of subdirs(providerDir)) {
      const projectDir = path.join(providerDir, project);
      for (const session of subdirs(projectDir)) {
        await breathe?.();
        const dir = path.join(projectDir, session);
        const meta = readMeta(dir);
        if (meta?.projectSlug && meta.sessionId) {
          out.push({ dir, meta: { ...meta, provider: provider as Provider } });
        }
      }
    }
  }
  return out;
}

/** La copia de una sesión concreta, sin recorrer el almacén. */
export function vaultEntryOf(vaultRoot: string, session: DiscoveredSession): VaultEntry | undefined {
  const dir = sessionDir(vaultRoot, session);
  const meta = readMeta(dir);
  return meta && { dir, meta };
}

function subdirs(dir: string): string[] {
  try {
    return fs
      .readdirSync(dir, { withFileTypes: true })
      .filter((e) => e.isDirectory())
      .map((e) => e.name);
  } catch {
    return [];
  }
}

function readMeta(dir: string): Readonly<SessionMeta> | undefined {
  try {
    return readMetaCached(path.join(dir, 'meta.json'));
  } catch {
    return undefined; // meta ilegible: se ignora, pero no se rompe el listado
  }
}

/** Una parte tal y como quedó en el almacén, mirando si su original sigue en su sitio. */
function partFromVault(entry: VaultEntry, dirName: string): SessionPart | undefined {
  const base = path.join(entry.dir, 'parts', dirName);
  const generation = latestGeneration(base);
  if (!generation) {
    return undefined;
  }
  let state;
  try {
    state = readStateCached(statePath(base, generation));
  } catch {
    return undefined;
  }
  if (!state) {
    return undefined;
  }
  const rel = state.rel;
  const source = entry.meta.parts?.find((p) => p.rel === rel)?.path ?? originalPathOf(entry.meta, rel);
  const part = { kind: kindOf(rel, isMemory(entry.meta)), path: source, rel };
  try {
    const st = fs.statSync(source);
    return { ...part, size: st.size, mtimeMs: st.mtimeMs };
  } catch {
    return {
      ...part,
      size: state.copiedBytes,
      mtimeMs: state.sourceMtimeMs ?? (Date.parse(state.updatedAt) || 0),
      gone: true,
    };
  }
}

/** La sesión entera desde la copia, para cuando su original ya no aparece en el disco. */
export async function sessionFromVault(entry: VaultEntry, breathe?: Breathe): Promise<DiscoveredSession | undefined> {
  const parts: SessionPart[] = [];
  for (const dirName of subdirs(path.join(entry.dir, 'parts'))) {
    await breathe?.();
    const part = partFromVault(entry, dirName);
    if (part) {
      parts.push(part);
    }
  }
  if (!parts.length) {
    return undefined;
  }
  // La principal, la primera: quien la busca por posición no debe depender del orden del disco.
  parts.sort((a, b) => Number(b.kind === 'main') - Number(a.kind === 'main') || a.rel.localeCompare(b.rel));
  const { meta } = entry;
  return {
    provider: meta.provider,
    projectSlug: meta.projectSlug,
    sessionId: meta.sessionId,
    parts,
    totalBytes: parts.reduce((n, p) => n + p.size, 0),
    lastModified: parts.reduce((n, p) => Math.max(n, p.mtimeMs), 0) || Date.parse(meta.lastBackupAt) || 0,
    origin: 'vault',
    title: meta.title,
    cwd: meta.cwd,
  };
}

export async function discoverVault(vaultRoot: string, breathe?: Breathe): Promise<DiscoveredSession[]> {
  const out: DiscoveredSession[] = [];
  for (const entry of await listVault(vaultRoot, breathe)) {
    const session = await sessionFromVault(entry, breathe);
    if (session) {
      out.push(session);
    }
  }
  return out;
}

/**
 * Une lo que hay en disco con lo que hay en el almacén. Una sesión que sigue en disco puede
 * haber perdido partes —una salida de herramienta, la carpeta de subagentes—: esas también se
 * listan, marcadas como desaparecidas, porque si no nadie sabría que se pueden recuperar.
 */
export async function mergeWithVault(
  onDisk: readonly DiscoveredSession[],
  entries: readonly VaultEntry[],
  breathe?: Breathe,
): Promise<DiscoveredSession[]> {
  const byKey = new Map(onDisk.map((s) => [sessionKey(s), s]));
  for (const entry of entries) {
    const key = sessionKey(entry.meta);
    const session = byKey.get(key);
    if (!session) {
      const rescued = await sessionFromVault(entry, breathe);
      if (rescued) {
        byKey.set(key, rescued);
      }
      continue;
    }
    const present = new Set(session.parts.map((p) => p.rel));
    const gone: SessionPart[] = [];
    for (const known of entry.meta.parts ?? []) {
      if (present.has(known.rel)) {
        continue;
      }
      await breathe?.();
      const part = partFromVault(entry, partDirName(known.rel));
      if (part?.gone) {
        gone.push(part);
      }
    }
    if (gone.length) {
      byKey.set(key, { ...session, parts: [...session.parts, ...gone] });
    }
  }
  return [...byKey.values()];
}

/** Compatibilidad con almacenes escritos antes de que `meta.json` guardara las rutas. */
function originalPathOf(meta: SessionMeta, rel: string): string {
  if (rel === 'main.jsonl') {
    return path.join(meta.sourceRoot, `${meta.sessionId}.jsonl`);
  }
  return path.join(meta.sourceRoot, meta.sessionId, ...rel.split('/'));
}
