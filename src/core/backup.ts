import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import { gunzip, gzip } from 'zlib';
import type { Breathe } from './breathe';
import { isMemory, MAIN_REL, type DiscoveredSession, type SessionPart } from './discover';
import { probeBuffer, probeFile, readRange, safeCutOffset, sha256 } from './hash';
import { t } from './i18n';
import { readStateCached } from './stateCache';
import {
  chunkPath,
  generationsOf,
  GZIP_LEVEL,
  latestGeneration,
  partDir,
  readJson,
  sessionDir,
  statePath,
  VAULT_FORMAT,
  writeAtomic,
  type ChunkRecord,
  type PartState,
  type SessionMeta,
} from './vault';

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

export type PlanAction = 'skip' | 'append' | 'new-generation' | 'missing' | 'wait' | 'error';

/** Tamaño de bloque de trabajo: acota la memoria y da granularidad ante cortes. */
export const CHUNK_BYTES = 8 * 1024 * 1024;
/** Tope para una sola línea sin salto: más allá se copia en crudo en vez de crecer sin fin. */
export const MAX_LINE_BYTES = 64 * 1024 * 1024;
/**
 * Pasado este tiempo sin que el fichero cambie, una última línea a medias ya no se va a
 * terminar: se copia como está. Si no, la sesión que se cortó de golpe aparecería «con cambios
 * pendientes» para siempre y su último trozo no se guardaría nunca.
 */
export const STALE_TAIL_MS = 10 * 60 * 1000;

export interface PartPlan {
  readonly action: PlanAction;
  readonly rel: string;
  /** Bytes que se copiarían en este ciclo (0 salvo en `append`/`new-generation`). */
  readonly pending: number;
  readonly reason?: string;
}

export interface BackupHooks {
  /** Se llama tras cada bloque copiado: sirve para latir el lock en ficheros muy grandes. */
  readonly onProgress?: () => void;
  /** Bytes que ha ocupado de verdad en el almacén lo que se acaba de escribir. */
  readonly onStored?: (bytes: number) => void;
  /** Se consulta entre bloques y entre partes: lo ya copiado queda coherente. */
  readonly stop?: () => boolean;
  readonly breathe?: Breathe;
}

/**
 * ¿Se puede dar por igual sin leer ni un byte? Mismo tamaño y misma fecha que la última vez que
 * se comprobó. En copias escritas antes de guardar la fecha, vale que el original no se haya
 * tocado desde que se copió.
 */
export function isUnchanged(source: { size: number; mtimeMs: number }, state: Readonly<PartState>): boolean {
  if (source.size !== state.copiedBytes) {
    return false;
  }
  return state.sourceMtimeMs !== undefined
    ? state.sourceMtimeMs === source.mtimeMs
    : source.mtimeMs <= Date.parse(state.updatedAt);
}

/**
 * Decide qué hacer con una parte, sin tocar nada.
 *
 * Se comparan las DOS puntas del tramo ya copiado: solo la cola dejaría pasar una
 * reescritura que la conservase, y la restauración produciría un fichero que cuadra con
 * su hash acumulado sin ser el original (hallazgo T-10).
 */
export function planPart(sourcePath: string, rel: string, state: Readonly<PartState> | undefined): PartPlan {
  let size: number;
  try {
    size = fs.statSync(sourcePath).size;
  } catch {
    return { action: 'missing', rel, pending: 0, reason: t('the original is no longer on disk') };
  }

  if (!state || state.copiedBytes === 0) {
    return size === 0
      ? { action: 'skip', rel, pending: 0, reason: t('empty') }
      : { action: 'append', rel, pending: size };
  }

  if (size < state.copiedBytes) {
    return { action: 'new-generation', rel, pending: size, reason: t('the file got shorter') };
  }

  const probes = probeFile(sourcePath, state.copiedBytes);
  if (probes.head !== state.headHash) {
    return { action: 'new-generation', rel, pending: size, reason: t('the beginning changed') };
  }
  if (probes.tail !== state.tailHash) {
    return { action: 'new-generation', rel, pending: size, reason: t('the end changed') };
  }
  if (probes.mid !== (state.midHash ?? '')) {
    return { action: 'new-generation', rel, pending: size, reason: t('the middle changed') };
  }
  if (size === state.copiedBytes) {
    return { action: 'skip', rel, pending: 0 };
  }
  return { action: 'append', rel, pending: size - state.copiedBytes };
}

export interface PartResult {
  readonly rel: string;
  readonly action: PlanAction;
  readonly bytesCopied: number;
  /** Lo que ha ocupado en el almacén, ya comprimido. */
  readonly storedBytes: number;
  readonly generation: number;
  readonly reason?: string;
}

function saveState(base: string, state: PartState): void {
  const file = statePath(base, state.generation);
  writeAtomic(file, JSON.stringify(state, null, 2));
  readStateCached.remember(file, state);
}

/** Ejecuta un ciclo sobre una parte. Solo escribe dentro del almacén. */
export async function backupPart(
  vaultRoot: string,
  session: DiscoveredSession,
  part: SessionPart,
  hooks: BackupHooks = {},
): Promise<PartResult> {
  const base = partDir(vaultRoot, session, part.rel);
  let generation = latestGeneration(base);
  let state = generation ? readStateCached(statePath(base, generation)) : undefined;
  const nothing = { rel: part.rel, bytesCopied: 0, storedBytes: 0 };

  // La fecha se toma ANTES de leer: si alguien escribe mientras se copia, la próxima
  // comprobación la verá distinta y volverá a mirar.
  let source: fs.Stats;
  try {
    source = fs.statSync(part.path);
  } catch {
    return { ...nothing, action: 'missing', generation, reason: t('the original is no longer on disk') };
  }
  if (state && isUnchanged(source, state)) {
    return { ...nothing, action: 'skip', generation };
  }

  const plan = planPart(part.path, part.rel, state);
  if (plan.action === 'missing') {
    return { ...nothing, action: 'missing', generation, reason: plan.reason };
  }
  if (plan.action === 'skip') {
    if (state && state.sourceMtimeMs !== source.mtimeMs && state.copiedBytes === source.size) {
      saveState(base, { ...state, sourceMtimeMs: source.mtimeMs });
    }
    return { ...nothing, action: 'skip', generation, reason: plan.reason };
  }

  if (plan.action === 'new-generation') {
    if (state) {
      saveState(base, { ...state, closed: true });
    }
    generation += 1;
    state = undefined;
  }
  if (generation === 0) {
    generation = 1;
  }

  const size = source.size;
  const isJsonl = part.rel.endsWith('.jsonl');
  const settled = Date.now() - source.mtimeMs > STALE_TAIL_MS;
  let from = state?.copiedBytes ?? 0;
  let chunks: ChunkRecord[] = [...(state?.chunks ?? [])];
  let copied = 0;
  let stored = 0;

  // Se avanza por bloques y se persiste el estado tras cada uno: así la primera copia de un
  // fichero de 324 MB no se lee de golpe (el criterio de memoria es 300 MB de RSS para TODO
  // el proceso) y un corte a mitad de barrido deja una copia coherente hasta el último bloque.
  while (from < size && !(copied > 0 && hooks.stop?.())) {
    let want = Math.min(CHUNK_BYTES, size - from);
    let block = readRange(part.path, from, want);
    if (block.length === 0) {
      break; // el fichero ha encogido mientras se copiaba: el próximo ciclo lo verá
    }
    let usable = isJsonl ? safeCutOffset(block) : block.length;

    // Una línea más larga que el bloque: se amplía la ventana hasta encontrar su final.
    while (isJsonl && usable === 0 && want < MAX_LINE_BYTES && from + want < size) {
      want = Math.min(want * 2, MAX_LINE_BYTES, size - from);
      block = readRange(part.path, from, want);
      usable = safeCutOffset(block);
    }
    if (usable === 0) {
      if (isJsonl && from + want >= size && !settled) {
        break; // la cola es una línea a medias: se recoge en el ciclo siguiente
      }
      usable = block.length; // línea gigantesca sin frontera, o cola que ya nadie va a terminar
    }

    const payload = block.subarray(0, usable);
    // max(n)+1, no chunks.length+1: si un ciclo anterior dejó un trozo sin registrar, no se pisa.
    const n = chunks.reduce((max, c) => Math.max(max, c.n), 0) + 1;
    const packed = await gzipAsync(payload, { level: GZIP_LEVEL });
    writeAtomic(chunkPath(base, generation, n), packed);

    const to = from + usable;
    chunks = [...chunks, { n, from, to, sha256: sha256(payload) }];
    // La mayoría de los ficheros caben en un bloque: releerlos sería abrir miles de veces de más.
    const probes = from === 0 ? probeBuffer(payload) : probeFile(part.path, to);
    saveState(base, {
      formatVersion: VAULT_FORMAT,
      rel: part.rel,
      generation,
      copiedBytes: to,
      headHash: probes.head,
      tailHash: probes.tail,
      midHash: probes.mid,
      chunks,
      updatedAt: new Date().toISOString(),
      sourceMtimeMs: source.mtimeMs,
      closed: false,
    });

    copied += usable;
    stored += packed.length;
    from = to;
    // Una sola parte de 324 MB puede tardar más que el plazo del lock: si el latido solo se
    // diera entre sesiones, otra ventana la daría por abandonada y escribiría encima.
    hooks.onStored?.(packed.length);
    hooks.onProgress?.();
    await hooks.breathe?.();
  }

  if (copied === 0) {
    return { ...nothing, action: 'wait', generation, reason: t('no complete line yet') };
  }

  // El motivo viaja con el resultado: es lo que el informe le enseña al usuario cuando
  // una sesión rota de generación ("la cabecera ha cambiado", "el fichero ha encogido").
  return { rel: part.rel, action: plan.action, bytesCopied: copied, storedBytes: stored, generation, reason: plan.reason };
}

export interface SessionResult {
  readonly sessionId: string;
  readonly parts: readonly PartResult[];
  readonly bytesCopied: number;
  readonly storedBytes: number;
}

/** Conserva las rutas conocidas aunque una parte ya no aparezca en el origen. */
function mergeParts(
  previous: { rel: string; path: string }[] | undefined,
  current: { rel: string; path: string }[],
): { rel: string; path: string }[] {
  const byRel = new Map((previous ?? []).map((p) => [p.rel, p]));
  for (const part of current) {
    byRel.set(part.rel, part);
  }
  return [...byRel.values()];
}

export async function backupSession(
  vaultRoot: string,
  session: DiscoveredSession,
  hooks: BackupHooks = {},
): Promise<SessionResult> {
  const metaFile = path.join(sessionDir(vaultRoot, session), 'meta.json');
  let previous: SessionMeta | undefined;
  try {
    previous = readJson<SessionMeta>(metaFile);
  } catch {
    previous = undefined; // meta ilegible: se reescribe, los trozos no dependen de ella
  }

  const parts: PartResult[] = [];
  for (const part of session.parts) {
    if (hooks.stop?.()) {
      break;
    }
    await hooks.breathe?.();
    // Un fallo de E/S en una parte (antivirus, fichero bloqueado, disco lleno) no puede
    // tumbar la copia del resto: se anota como 'error' y se sigue.
    try {
      parts.push(await backupPart(vaultRoot, session, part, hooks));
    } catch (err) {
      parts.push({
        rel: part.rel,
        action: 'error',
        bytesCopied: 0,
        storedBytes: 0,
        generation: 0,
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }

  if (parts.length) {
    const now = new Date().toISOString();
    const gone = (rel: string): boolean => parts.some((p) => p.rel === rel && p.action === 'missing');
    const seen = parts.some((p) => p.action !== 'missing');
    const meta: SessionMeta = {
      formatVersion: VAULT_FORMAT,
      provider: session.provider,
      projectSlug: session.projectSlug,
      sessionId: session.sessionId,
      firstSeenAt: previous?.firstSeenAt ?? now,
      // Pulsar «copiar» sobre algo cuyo original ya no existe no es una copia nueva.
      lastBackupAt: seen || !previous ? now : previous.lastBackupAt,
      orphan: isMemory(session) ? !seen : gone(MAIN_REL),
      sourceRoot: path.dirname(session.parts[0].path),
      // Las rutas originales viajan con la copia: sin ellas, una sesión ya borrada no sabría
      // dónde volver.
      parts: mergeParts(previous?.parts, session.parts.map((p) => ({ rel: p.rel, path: p.path }))),
      title: session.title ?? previous?.title,
      cwd: session.cwd ?? previous?.cwd,
    };
    writeAtomic(metaFile, JSON.stringify(meta, null, 2));
  }

  return {
    sessionId: session.sessionId,
    parts,
    bytesCopied: parts.reduce((n, p) => n + p.bytesCopied, 0),
    storedBytes: parts.reduce((n, p) => n + p.storedBytes, 0),
  };
}

/** Estado de una generación (la última si no se indica), con sus trozos en orden. */
export function generationState(
  vaultRoot: string,
  session: DiscoveredSession,
  rel: string,
  generation?: number,
): { base: string; state: Readonly<PartState>; chunks: ChunkRecord[] } {
  const base = partDir(vaultRoot, session, rel);
  const gen = generation ?? latestGeneration(base);
  if (gen === 0) {
    throw new Error(t('There is no copy of {0}.', rel));
  }
  const state = readStateCached(statePath(base, gen));
  if (!state) {
    throw new Error(t('The copy of {0} has no readable state (version {1}).', rel, gen));
  }
  const chunks = [...state.chunks].sort((a, b) => a.from - b.from);
  let offset = 0;
  for (const chunk of chunks) {
    if (chunk.from !== offset) {
      throw new Error(t('Chunk {0} of {1} is out of place ({2} instead of {3}).', chunk.n, rel, chunk.from, offset));
    }
    offset = chunk.to;
  }
  if (offset !== state.copiedBytes) {
    throw new Error(t('The copy of {0} is incomplete ({1} of {2} bytes).', rel, offset, state.copiedBytes));
  }
  return { base, state, chunks };
}

/** Un trozo, descomprimido y verificado contra su huella. */
export async function readChunk(base: string, state: Readonly<PartState>, chunk: ChunkRecord): Promise<Buffer> {
  const packed = fs.readFileSync(chunkPath(base, state.generation, chunk.n));
  let raw: Buffer | undefined;
  try {
    raw = await gunzipAsync(packed, { maxOutputLength: Math.max(1, chunk.to - chunk.from) });
  } catch {
    raw = undefined;
  }
  if (!raw || sha256(raw) !== chunk.sha256) {
    throw new Error(t('Chunk {0} of {1} is corrupt.', chunk.n, state.rel));
  }
  return raw;
}

/**
 * Reconstruye una parte desde el almacén y verifica cada trozo. Carga todo en memoria: para
 * escribir a disco, `restore.ts` va trozo a trozo.
 */
export async function rebuildPart(
  vaultRoot: string,
  session: DiscoveredSession,
  rel: string,
  generation?: number,
): Promise<Buffer> {
  return (await rebuildTail(vaultRoot, session, rel, Infinity, generation)).data;
}

/** El final de una parte, sin descomprimir lo que queda por delante. */
export async function rebuildTail(
  vaultRoot: string,
  session: DiscoveredSession,
  rel: string,
  maxBytes: number,
  generation?: number,
): Promise<{ data: Buffer; truncated: boolean }> {
  const { base, state, chunks } = generationState(vaultRoot, session, rel, generation);
  let first = chunks.length;
  while (first > 0 && state.copiedBytes - (chunks[first]?.from ?? state.copiedBytes) < maxBytes) {
    first--;
  }
  const blocks: Buffer[] = [];
  for (const chunk of chunks.slice(first)) {
    blocks.push(await readChunk(base, state, chunk));
  }
  return { data: Buffer.concat(blocks), truncated: first > 0 };
}

export interface PartVersion {
  readonly generation: number;
  readonly bytes: number;
  readonly updatedAt: string;
}

/** Versiones guardadas de una parte, de la más reciente a la más antigua. */
export function partVersions(vaultRoot: string, session: DiscoveredSession, rel: string): PartVersion[] {
  const base = partDir(vaultRoot, session, rel);
  const out: PartVersion[] = [];
  for (const generation of generationsOf(base).reverse()) {
    try {
      const state = readStateCached(statePath(base, generation));
      if (state && state.copiedBytes > 0) {
        out.push({ generation, bytes: state.copiedBytes, updatedAt: state.updatedAt });
      }
    } catch {
      /* una versión ilegible no impide ofrecer las demás */
    }
  }
  return out;
}
