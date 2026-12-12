import * as fs from 'fs';
import * as path from 'path';
import type { Breathe } from './breathe';
import {
  claudeMemoryDir,
  claudeProjectsDir,
  claudeSessionPaths,
  codexSessionsDir,
  isSessionId,
  NON_SESSION_DIRS,
  type Env,
} from './paths';

export type Provider = 'claude-code' | 'codex';

export type PartKind = 'main' | 'subagent' | 'tool-result' | 'memory' | 'other';

/** Id con el que la memoria de un proyecto vive en el almacén, junto a sus sesiones. */
export const MEMORY_ID = 'memory';
export const MAIN_REL = 'main.jsonl';

/** Temporales de una restauración cortada a medias (ver `restore.ts`): no son de la sesión. */
const RESTORE_LEFTOVER = /\.sk-restore-\d+$/;

/** Tope de niveles al recorrer la carpeta de una sesión: defensa, no un caso conocido. */
const MAX_DEPTH = 12;

export interface SessionPart {
  readonly kind: PartKind;
  /** Ruta absoluta en el disco del usuario. */
  readonly path: string;
  /** Ruta dentro del almacén, relativa a la carpeta de la sesión. */
  readonly rel: string;
  readonly size: number;
  readonly mtimeMs: number;
  /** El fichero ya no está en disco, pero hay copia suya en el almacén. */
  readonly gone?: boolean;
}

export interface DiscoveredSession {
  readonly provider: Provider;
  readonly projectSlug: string;
  readonly sessionId: string;
  readonly parts: readonly SessionPart[];
  readonly totalBytes: number;
  readonly lastModified: number;
  /** De dónde sale: `vault` cuando solo se ha encontrado en el almacén. */
  readonly origin: 'disk' | 'vault';
  readonly title?: string;
  /** Carpeta de trabajo en la que se abrió la sesión, si la transcripción la dice. */
  readonly cwd?: string;
}

export interface DiscoveryResult {
  readonly sessions: readonly DiscoveredSession[];
  /** Lo que no se pudo leer, con su motivo. Nunca se lanza: un proveedor roto no tumba al otro. */
  readonly warnings: readonly string[];
}

export interface DiscoverOptions {
  readonly breathe?: Breathe;
  /** Si se pasa, solo estas sesiones, como `<slug>/<id>` (la memoria es `<slug>/memory`). */
  readonly only?: ReadonlySet<string>;
}

export function isMemory(session: { sessionId: string }): boolean {
  return session.sessionId === MEMORY_ID;
}

export function sessionKey(session: { provider: Provider; projectSlug: string; sessionId: string }): string {
  return `${session.provider}/${session.projectSlug}/${session.sessionId}`;
}

export function kindOf(rel: string, memory = false): PartKind {
  if (memory) {
    return 'memory';
  }
  if (rel === MAIN_REL) {
    return 'main';
  }
  if (rel.startsWith('subagents/')) {
    return 'subagent';
  }
  if (rel.startsWith('tool-results/')) {
    return 'tool-result';
  }
  return 'other';
}

function statSafe(p: string): fs.Stats | undefined {
  try {
    return fs.statSync(p);
  } catch {
    return undefined;
  }
}

function readdirSafe(p: string, warnings: string[]): fs.Dirent[] {
  try {
    return fs.readdirSync(p, { withFileTypes: true });
  } catch (err) {
    warnings.push(`${p}: ${err instanceof Error ? err.message : String(err)}`);
    return [];
  }
}

/**
 * Todos los ficheros de una carpeta, a cualquier profundidad.
 *
 * Hasta la 0.2 se leían solo los ficheros sueltos de `subagents/` y `tool-results/`. Claude Code
 * guarda además `subagents/workflows/<id>/…`, `workflows/…` y el título puesto a mano, y todo eso
 * se quedaba fuera sin decirlo: medido en un equipo real, 8.536 ficheros y 853 MB. Como la lista
 * de carpetas cambia con cada versión de la herramienta, se copia lo que haya. Los enlaces
 * simbólicos no se siguen: `isFile()` e `isDirectory()` dan falso para ellos.
 */
async function filesUnder(
  root: string,
  memory: boolean,
  warnings: string[],
  breathe: Breathe | undefined,
): Promise<SessionPart[]> {
  const out: SessionPart[] = [];
  const walk = async (dir: string, rel: string, depth: number): Promise<void> => {
    await breathe?.();
    for (const entry of readdirSafe(dir, warnings)) {
      const full = path.join(dir, entry.name);
      const childRel = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (depth >= MAX_DEPTH) {
          warnings.push(`${full}: nested too deep, skipped`);
          continue;
        }
        await walk(full, childRel, depth + 1);
        continue;
      }
      if (!entry.isFile() || RESTORE_LEFTOVER.test(entry.name)) {
        continue;
      }
      const st = statSafe(full);
      if (st) {
        out.push({ kind: kindOf(childRel, memory), path: full, rel: childRel, size: st.size, mtimeMs: st.mtimeMs });
      }
    }
  };
  if (statSafe(root)?.isDirectory()) {
    await walk(root, '', 0);
  }
  return out;
}

function build(
  provider: Provider,
  projectSlug: string,
  sessionId: string,
  parts: SessionPart[],
): DiscoveredSession {
  return {
    provider,
    projectSlug,
    sessionId,
    parts,
    totalBytes: parts.reduce((n, p) => n + p.size, 0),
    lastModified: parts.reduce((n, p) => Math.max(n, p.mtimeMs), 0),
    origin: 'disk',
  };
}

/**
 * Descubre las sesiones de Claude Code. Una sesión es `<id>.jsonl` MÁS el directorio
 * hermano `<id>/` entero: copiar solo el `.jsonl` produce una copia falsa que aun así pasa
 * una comprobación de hash. La carpeta `memory/` de cada proyecto se devuelve como una
 * entrada propia (`sessionId === 'memory'`): no es una sesión, pero es irremplazable.
 */
export async function discoverClaude(
  env: Env,
  homeOverride?: string,
  options: DiscoverOptions = {},
): Promise<DiscoveryResult> {
  const { breathe, only } = options;
  const warnings: string[] = [];
  const sessions: DiscoveredSession[] = [];
  const projects = claudeProjectsDir(env, homeOverride);

  if (!statSafe(projects)?.isDirectory()) {
    return { sessions, warnings };
  }

  const wantedSlugs = only ? new Set([...only].map((k) => k.slice(0, k.lastIndexOf('/')))) : undefined;

  for (const projectEntry of readdirSafe(projects, warnings)) {
    if (!projectEntry.isDirectory() || (wantedSlugs && !wantedSlugs.has(projectEntry.name))) {
      continue;
    }
    const slug = projectEntry.name;
    const projectDir = path.join(projects, slug);

    if (!only || only.has(`${slug}/${MEMORY_ID}`)) {
      const files = await filesUnder(claudeMemoryDir(env, slug, homeOverride), true, warnings, breathe);
      if (files.length) {
        sessions.push(build('claude-code', slug, MEMORY_ID, files));
      }
    }

    for (const entry of readdirSafe(projectDir, warnings)) {
      if (!entry.isFile() || !entry.name.endsWith('.jsonl')) {
        continue;
      }
      const sessionId = entry.name.slice(0, -'.jsonl'.length);
      if (!isSessionId(sessionId) || (only && !only.has(`${slug}/${sessionId}`))) {
        continue;
      }
      const paths = claudeSessionPaths(env, slug, sessionId, homeOverride);
      const mainStat = statSafe(paths.transcript);
      if (!mainStat) {
        continue;
      }
      const main: SessionPart = {
        kind: 'main',
        path: paths.transcript,
        rel: MAIN_REL,
        size: mainStat.size,
        mtimeMs: mainStat.mtimeMs,
      };
      // Un fichero suelto que se llamara igual que la transcripción dentro del almacén la
      // pisaría: se deja fuera y se dice.
      const siblings = (await filesUnder(paths.dir, false, warnings, breathe)).filter((p) => {
        if (p.rel !== MAIN_REL) {
          return true;
        }
        warnings.push(`${p.path}: reserved name, skipped`);
        return false;
      });
      sessions.push(build('claude-code', slug, sessionId, [main, ...siblings]));
    }

    for (const name of NON_SESSION_DIRS) {
      const stray = path.join(projectDir, `${name}.jsonl`);
      if (!only && statSafe(stray)) {
        warnings.push(`${stray}: reserved name, not treated as a session`);
      }
    }
  }

  return { sessions, warnings };
}

/**
 * Codex: `sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl`, un fichero por sesión.
 * Los `.sqlite` de `~/.codex` quedan fuera de alcance a propósito: tienen WAL abierto y
 * copiarlos por rangos de bytes produce basura (hallazgo T-9).
 */
export async function discoverCodex(env: Env, options: DiscoverOptions = {}): Promise<DiscoveryResult> {
  const warnings: string[] = [];
  const sessions: DiscoveredSession[] = [];
  const root = codexSessionsDir(env);
  if (!statSafe(root)?.isDirectory()) {
    return { sessions, warnings };
  }

  const walk = async (dir: string, depth: number): Promise<void> => {
    await options.breathe?.();
    for (const entry of readdirSafe(dir, warnings)) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory() && depth < 3) {
        await walk(full, depth + 1);
        continue;
      }
      if (!entry.isFile() || !entry.name.startsWith('rollout-') || !entry.name.endsWith('.jsonl')) {
        continue;
      }
      const st = statSafe(full);
      if (!st) {
        continue;
      }
      const sessionId = entry.name.slice('rollout-'.length, -'.jsonl'.length);
      const slug = path.relative(root, dir).split(path.sep).join('-') || 'root';
      sessions.push(
        build('codex', slug, sessionId, [
          { kind: 'main', path: full, rel: MAIN_REL, size: st.size, mtimeMs: st.mtimeMs },
        ]),
      );
    }
  };

  await walk(root, 0);
  return { sessions, warnings };
}
