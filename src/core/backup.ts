import * as fs from 'fs';
import * as path from 'path';
import { promisify } from 'util';
import { gunzip, gzip } from 'zlib';
import type { Breathe } from './breathe';
import { isMemory, MAIN_REL, type DiscoveredSession, type SessionPart } from './discover';
import { openForRanges, probeBuffer, probeFile, readRange, safeCutOffset, sha256 } from './hash';
import { t } from './i18n';
import { latestReadable, readableVersions, readStateCached } from './stateCache';
import {
  chunkPath,
  CorruptJsonError,
  generationDir,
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
  if (source.size !== state.copiedBytes || state.unverified) {
    return false;
  }
  return state.sourceMtimeMs !== undefined
    ? state.sourceMtimeMs === source.mtimeMs
    : source.mtimeMs <= Date.parse(state.updatedAt);
}

/** Hasta este tamaño se comprueba entero lo ya copiado; por encima, con sondas. */
const FULL_CHECK_BYTES = 8 * 1024 * 1024;

/** ¿Sigue el original teniendo, byte a byte, lo que guardan estos trozos? */
async function stillMatches(file: string, chunks: readonly ChunkRecord[], breathe?: Breathe): Promise<boolean> {
  const source = openForRanges(file);
  try {
    for (const chunk of chunks) {
      if (sha256(source.read(chunk.from, chunk.to - chunk.from)) !== chunk.sha256) {
        return false;
      }
      await breathe?.();
    }
    return true;
  } finally {
    source.close();
  }
}

/**
 * Decide qué hacer con una parte, sin tocar nada.
 *
 * Una transcripción enorme solo crece, y releerla entera en cada cambio no es viable: se
 * comparan las DOS puntas del tramo ya copiado y sondas repartidas por el medio (hallazgo
 * T-10). Todo lo demás —notas, JSON que se editan, transcripciones de tamaño normal— se
 * compara entero: con sondas, un cambio en mitad de una nota de 200 KB daba por buena una copia
 * que mezclaba el texto viejo con el nuevo.
 */
export async function planPart(
  sourcePath: string,
  rel: string,
  state: Readonly<PartState> | undefined,
  breathe?: Breathe,
): Promise<PartPlan> {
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

  const rewritten = (reason: string): PartPlan => ({ action: 'new-generation', rel, pending: size, reason });
  if (size < state.copiedBytes) {
    return rewritten(t('the file got shorter'));
  }

  const probes = probeFile(sourcePath, state.copiedBytes);
  if (probes.head !== state.headHash) {
    return rewritten(t('the beginning changed'));
  }
  if (probes.tail !== state.tailHash) {
    return rewritten(t('the end changed'));
  }
  if (probes.mid !== (state.midHash ?? '')) {
    return rewritten(t('the middle changed'));
  }
  // Que haya cambiado la fecha y no el tamaño tampoco es crecer: también se mira entero.
  const growsOnly =
    rel.endsWith('.jsonl') && size > state.copiedBytes && state.copiedBytes > FULL_CHECK_BYTES && !state.unverified;
  if (!growsOnly && !(await stillMatches(sourcePath, state.chunks, breathe))) {
    return rewritten(t('the middle changed'));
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

/** Cuántas veces se empieza de nuevo si el original se reescribe mientras se copia. */
const MAX_ATTEMPTS = 3;

/** Ejecuta un ciclo sobre una parte. Solo escribe dentro del almacén. */
export async function backupPart(
  vaultRoot: string,
  session: DiscoveredSession,
  part: SessionPart,
  hooks: BackupHooks = {},
): Promise<PartResult> {
  for (let attempt = 1; ; attempt++) {
    const result = await copyPart(partDir(vaultRoot, session, part.rel), part, hooks);
    if (!result.torn || attempt === MAX_ATTEMPTS || hooks.stop?.()) {
      return result;
    }
  }
}

/** Estado de la última versión, o ninguno si hay que empezar otra porque ese está dañado. */
function openState(base: string): { generation: number; state?: Readonly<PartState>; damaged?: boolean } {
  const generation = latestGeneration(base);
  if (!generation) {
    return { generation: 0 };
  }
  try {
    return { generation, state: readStateCached(statePath(base, generation)) };
  } catch (err) {
    if (err instanceof CorruptJsonError) {
      // Los trozos de esa versión no se tocan; lo que no puede ser es no volver a copiar nunca.
      return { generation, damaged: true };
    }
    throw err;
  }
}

async function copyPart(
  base: string,
  part: SessionPart,
  hooks: BackupHooks,
): Promise<PartResult & { readonly torn?: boolean }> {
  const opened = openState(base);
  let { generation, state } = opened;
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

  const plan = opened.damaged
    ? { action: 'new-generation' as const, rel: part.rel, pending: source.size, reason: t('the previous copy is damaged') }
    : await planPart(part.path, part.rel, state, hooks.breathe);
  if (plan.action === 'missing') {
    return { ...nothing, action: 'missing', generation, reason: plan.reason };
  }
  if (plan.action === 'skip') {
    if (state && state.copiedBytes === source.size && !isUnchanged(source, { ...state, updatedAt: '' })) {
      saveState(base, { ...state, sourceMtimeMs: source.mtimeMs, unverified: undefined });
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

  const before: PartState = state ?? {
    formatVersion: VAULT_FORMAT,
    rel: part.rel,
    generation,
    copiedBytes: 0,
    headHash: '',
    tailHash: '',
    midHash: '',
    chunks: [],
    updatedAt: new Date().toISOString(),
    closed: false,
  };
  const size = source.size;
  const isJsonl = part.rel.endsWith('.jsonl');
  const settled = Date.now() - source.mtimeMs > STALE_TAIL_MS;
  let from = before.copiedBytes;
  let chunks: ChunkRecord[] = [...before.chunks];
  let copied = 0;
  let stored = 0;
  let current: PartState | undefined;

  // Se avanza por bloques y se persiste el estado tras cada uno: así la primera copia de un
  // fichero de 324 MB no se lee de golpe (el criterio de memoria es 300 MB de RSS para TODO
  // el proceso) y un corte a mitad de barrido deja una copia coherente hasta el último bloque.
  while (from < size && !(copied > 0 && hooks.stop?.())) {
    let want = Math.min(CHUNK_BYTES, size - from);
    let block = readRange(part.path, from, want);
    if (block.length === 0) {
      break; // el fichero ha encogido mientras se copiaba: se ve al comprobarlo, abajo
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
    current = {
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
    };
    if (to < size) {
      // Las huellas salen del fichero de ahora y el trozo, del de hace un momento: si el proceso
      // muere aquí, la marca obliga a compararlo entero antes de seguir.
      saveState(base, { ...current, unverified: true });
    }

    copied += usable;
    stored += packed.length;
    from = to;
    // Una sola parte de 324 MB puede tardar más que el plazo del lock: si el latido solo se
    // diera entre sesiones, otra ventana la daría por abandonada y escribiría encima.
    hooks.onStored?.(packed.length);
    hooks.onProgress?.();
    await hooks.breathe?.();
  }

  // Los bloques se leen en momentos distintos. Si el fichero se ha tocado mientras tanto puede
  // ser que haya crecido, que es lo normal, o que se haya reescrito: entonces lo copiado es
  // mitad de uno y mitad de otro, y no vale. Se vuelve a donde se estaba.
  if (current && touchedSince(part.path, source) && !(await stillMatches(part.path, chunks, hooks.breathe))) {
    if (before.copiedBytes > 0) {
      saveState(base, before);
    } else {
      // Nada que conservar, y una versión vacía sería la «última» para la 0.2.2.
      fs.rmSync(generationDir(base, generation), { recursive: true, force: true });
    }
    hooks.onStored?.(-stored);
    return {
      ...nothing,
      storedBytes: stored,
      action: 'wait',
      generation,
      torn: true,
      reason: t('it was being rewritten while it was copied'),
    };
  }

  if (!current) {
    return { ...nothing, action: 'wait', generation, reason: t('no complete line yet') };
  }
  saveState(base, current);

  // El motivo viaja con el resultado: es lo que el informe le enseña al usuario cuando
  // una sesión rota de generación ("la cabecera ha cambiado", "el fichero ha encogido").
  return { rel: part.rel, action: plan.action, bytesCopied: copied, storedBytes: stored, generation, reason: plan.reason };
}

function touchedSince(file: string, before: fs.Stats): boolean {
  try {
    const now = fs.statSync(file);
    return now.mtimeMs !== before.mtimeMs || now.size !== before.size;
  } catch {
    return false; // se ha borrado: lo copiado es lo último que hubo
  }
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

  const now = new Date().toISOString();
  const paths = mergeParts(previous?.parts, session.parts.map((p) => ({ rel: p.rel, path: p.path })));
  const base = {
    formatVersion: VAULT_FORMAT,
    provider: session.provider,
    projectSlug: session.projectSlug,
    sessionId: session.sessionId,
    firstSeenAt: previous?.firstSeenAt ?? now,
    sourceRoot: path.dirname(session.parts[0].path),
    // Las rutas originales viajan con la copia: sin ellas, una sesión ya borrada no sabría
    // dónde volver.
    parts: paths,
    title: session.title ?? previous?.title,
    cwd: session.cwd ?? previous?.cwd,
  };
  if (paths.length !== (previous?.parts?.length ?? 0) && !hooks.stop?.()) {
    // La ficha va también por delante: si la copia se corta a medias y el original desaparece,
    // los trozos que haya solo se encuentran a través de ella.
    const early: SessionMeta = { ...base, lastBackupAt: previous?.lastBackupAt ?? now, orphan: previous?.orphan ?? false };
    writeAtomic(metaFile, JSON.stringify(early, null, 2));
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
    const gone = (rel: string): boolean => parts.some((p) => p.rel === rel && p.action === 'missing');
    const seen = parts.some((p) => p.action !== 'missing');
    const meta: SessionMeta = {
      ...base,
      // Pulsar «copiar» sobre algo cuyo original ya no existe no es una copia nueva.
      lastBackupAt: seen || !previous ? new Date().toISOString() : previous.lastBackupAt,
      orphan: isMemory(session) ? !seen : gone(MAIN_REL),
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
  if (latestGeneration(base) === 0) {
    throw new Error(t('There is no copy of {0}.', rel));
  }
  const state = generation ? readStateCached(statePath(base, generation)) : latestReadable(base);
  if (!state) {
    throw new Error(t('The copy of {0} has no readable version.', rel));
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
  return readableVersions(partDir(vaultRoot, session, rel)).map((state) => ({
    generation: state.generation,
    bytes: state.copiedBytes,
    updatedAt: state.updatedAt,
  }));
}
