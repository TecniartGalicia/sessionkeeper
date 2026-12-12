import * as fs from 'fs';
import * as path from 'path';
import { sha256 } from './hash';
import { vaultProjectDirName } from './paths';
import type { Breathe } from './breathe';
import type { DiscoveredSession, Provider } from './discover';
import { t } from './i18n';

export const VAULT_FORMAT = 1;

/** Nivel de gzip: medido, el 6 da un 12 % menos de tamaño a costa de un 45 % más de CPU. */
export const GZIP_LEVEL = 4;

export interface VaultManifest {
  readonly formatVersion: number;
  readonly hostId: string;
  readonly createdAt: string;
  budgetBytes: number;
}

export interface ChunkRecord {
  readonly n: number;
  readonly from: number;
  readonly to: number;
  readonly sha256: string;
}

export interface PartState {
  readonly formatVersion: number;
  readonly rel: string;
  readonly generation: number;
  copiedBytes: number;
  headHash: string;
  tailHash: string;
  /** Huella de las sondas intermedias; vacía si el fichero es más corto que dos sondas. */
  midHash: string;
  chunks: ChunkRecord[];
  updatedAt: string;
  /** `mtime` del original en la última comprobación: si no ha cambiado, no hace falta releerlo. */
  sourceMtimeMs?: number;
  /**
   * La copia de un fichero de varios bloques está a medias: se puso tras un bloque intermedio y
   * se quita al comprobarla entera. Si aparece al abrir es que el proceso murió por el camino.
   */
  unverified?: boolean;
  /** Puesto a true cuando se abre una generación posterior; la cerrada sigue restaurable. */
  closed: boolean;
}

export interface SessionMeta {
  readonly formatVersion: number;
  readonly provider: Provider;
  /** Slug completo, porque en el almacén va acortado para no pasarse de MAX_PATH. */
  readonly projectSlug: string;
  readonly sessionId: string;
  firstSeenAt: string;
  lastBackupAt: string;
  /** True cuando el original ya no está en disco: la copia es lo único que queda. */
  orphan: boolean;
  sourceRoot: string;
  /** Ruta original de cada parte, para poder restaurarla cuando ya no exista en disco. */
  parts?: { rel: string; path: string }[];
  /** Para reconocerla cuando el original ya no esté. */
  title?: string;
  cwd?: string;
}

/** Permisos del almacén: solo el dueño. Las transcripciones pueden contener credenciales. */
export const DIR_MODE = 0o700;
export const FILE_MODE = 0o600;

const RETRYABLE = new Set(['EPERM', 'EACCES', 'EBUSY', 'ENOTEMPTY']);

export function sleepBusy(ms: number): void {
  const until = Date.now() + ms;
  while (Date.now() < until) {
    /* espera activa: son decenas de milisegundos y no hay await en esta capa */
  }
}

/** La carpeta casi siempre existe ya: se crea solo si falta, en vez de preguntarlo cada vez. */
function openCreatingDir(file: string): number {
  try {
    return fs.openSync(file, 'w', FILE_MODE);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw err;
    }
    fs.mkdirSync(path.dirname(file), { recursive: true, mode: DIR_MODE });
    return fs.openSync(file, 'w', FILE_MODE);
  }
}

/**
 * Escritura atómica: temporal + `rename`, con `fsync` antes de renombrar.
 *
 * El `rename` sobre un destino existente falla con EPERM en Windows cuando el antivirus o
 * el indexador tienen el fichero abierto un instante — medido en este equipo: **118 fallos
 * de 2.000 escrituras** del mismo fichero. Sin reintento, ese 6 % aborta la copia entera.
 */
export function writeAtomic(file: string, data: Buffer | string): void {
  const tmp = `${file}.tmp-${process.pid}`;
  const fd = openCreatingDir(tmp);
  try {
    fs.writeFileSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }

  let delay = 10;
  for (let attempt = 0; ; attempt++) {
    try {
      fs.renameSync(tmp, file);
      return;
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      if (attempt >= 5 || !RETRYABLE.has(code)) {
        try {
          fs.rmSync(tmp, { force: true });
        } catch {
          /* el temporal se limpiará en el próximo `sweepTempFiles` */
        }
        throw err;
      }
      sleepBusy(delay);
      delay = Math.min(delay * 2, 200);
    }
  }
}

/** El fichero está y se puede leer, pero no contiene JSON: no va a arreglarse solo. */
export class CorruptJsonError extends Error {}

/**
 * Lee un JSON del almacén. Solo "no existe" devuelve `undefined`: un fichero **ilegible**
 * (bloqueado, a medio sincronizar, corrupto) tiene que propagarse, porque tratarlo como
 * inexistente hace que el motor recopie desde cero encima de los trozos ya escritos.
 */
export function readJson<T>(file: string): T | undefined {
  let raw: string;
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw err;
  }
  try {
    return JSON.parse(raw) as T;
  } catch (err) {
    throw new CorruptJsonError(t('{0} is not readable JSON: {1}', file, err instanceof Error ? err.message : String(err)));
  }
}

/**
 * Recorre el almacén una vez y devuelve lo que ocupa; de paso puede borrar los restos de
 * escrituras atómicas interrumpidas. Lo segundo solo con el lock cogido: un temporal de otra
 * ventana que está copiando ahora mismo no es un resto.
 */
export async function scanVault(
  dir: string,
  options: { readonly sweepTemp?: boolean; readonly breathe?: Breathe } = {},
): Promise<{ bytes: number; swept: number }> {
  let bytes = 0;
  let swept = 0;
  const walk = async (current: string): Promise<void> => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    await options.breathe?.();
    for (const entry of entries) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full);
        continue;
      }
      try {
        if (options.sweepTemp && /\.tmp-\d+$/.test(entry.name)) {
          fs.rmSync(full, { force: true });
          swept++;
          continue;
        }
        bytes += fs.statSync(full).size;
      } catch {
        /* puede desaparecer entre el listado y el stat, o estar abierto por otro */
      }
    }
  };
  await walk(dir);
  return { bytes, swept };
}

/** Identificador de equipo: evita que dos máquinas choquen en una carpeta sincronizada. */
export function hostId(hostname: string): string {
  const clean = hostname.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
  return `${clean.slice(0, 24) || 'host'}-${sha256(hostname).slice(0, 6)}`;
}

/** Tope por defecto del almacén, medido en lo que ocupa de verdad (comprimido). */
export const DEFAULT_BUDGET_BYTES = 10 * 1024 * 1024 * 1024;
/**
 * El que escribían las versiones anteriores, que además contaban bytes sin comprimir. Si el
 * manifiesto lo conserva es que nadie lo eligió: se trata como «sin decidir».
 */
const LEGACY_BUDGET_BYTES = 2 * 1024 * 1024 * 1024;

/** Manda el ajuste; si no lo hay, lo que alguien pusiera a mano en el manifiesto. 0 = sin tope. */
export function effectiveBudget(manifest: VaultManifest, configured?: number): number {
  if (configured !== undefined) {
    return configured;
  }
  return manifest.budgetBytes === LEGACY_BUDGET_BYTES || typeof manifest.budgetBytes !== 'number'
    ? DEFAULT_BUDGET_BYTES
    : manifest.budgetBytes;
}

export function ensureManifest(vaultRoot: string, host: string): VaultManifest {
  const file = path.join(vaultRoot, 'manifest.json');
  const existing = readJson<VaultManifest>(file);
  if (existing) {
    return existing;
  }
  const manifest: VaultManifest = {
    formatVersion: VAULT_FORMAT,
    hostId: host,
    createdAt: new Date().toISOString(),
    budgetBytes: DEFAULT_BUDGET_BYTES,
  };
  writeAtomic(file, JSON.stringify(manifest, null, 2));
  return manifest;
}

export function sessionDir(vaultRoot: string, session: DiscoveredSession): string {
  const project = vaultProjectDirName(session.projectSlug, sha256(session.projectSlug).slice(0, 8));
  return path.join(vaultRoot, session.provider, project, session.sessionId);
}

/**
 * Directorio de una parte dentro de la sesión. El `rel` puede traer subdirectorios y
 * nombres largos, así que se aplana y, si se pasa, se acorta con hash: en Windows la ruta
 * completa tiene que caber aunque `LongPathsEnabled` esté desactivado (hallazgo T-11).
 */
export function partDirName(rel: string): string {
  const flat = rel.replace(/[\\/]/g, '__');
  return flat.length <= 48 && !isAmbiguous(rel, flat) ? flat : `${flat.slice(0, 40)}-${sha256(rel).slice(0, 8)}`;
}

/** Lo único que copiaban las versiones anteriores a la 0.3: su nombre no puede cambiar nunca. */
const LEGACY_REL = /^(?:subagents|tool-results)\/[^/]+$/;

/**
 * `a/b.md` y `a__b.md` son ficheros distintos con el mismo nombre aplanado. Se separan con un
 * hash, salvo lo que ya se copiaba antes, que conserva su carpeta para que la 0.2.2 la encuentre:
 * son los demás los que se apartan de esos nombres.
 */
function isAmbiguous(rel: string, flat: string): boolean {
  return !LEGACY_REL.test(rel) && (rel.includes('__') || flat.includes('___') || /^(?:subagents|tool-results)__/.test(flat));
}

export function partDir(vaultRoot: string, session: DiscoveredSession, rel: string): string {
  return path.join(sessionDir(vaultRoot, session), 'parts', partDirName(rel));
}

export function generationDir(base: string, generation: number): string {
  return path.join(base, `gen-${String(generation).padStart(3, '0')}`);
}

/** Formato máximo del almacén que esta versión entiende. */
export const MAX_SUPPORTED_FORMAT = VAULT_FORMAT;

/**
 * Un almacén escrito por una versión más nueva no se puede leer a medias: mejor decirlo que
 * devolver datos incompletos.
 */
export function assertReadableFormat(manifest: VaultManifest | undefined): void {
  if (manifest && manifest.formatVersion > MAX_SUPPORTED_FORMAT) {
    throw new Error(
      t(
        'This vault uses format {0} and this version of SessionKeeper understands up to {1}: update the extension.',
        manifest.formatVersion,
        MAX_SUPPORTED_FORMAT,
      ),
    );
  }
}

export function statePath(base: string, generation: number): string {
  return path.join(generationDir(base, generation), 'gen.json');
}

export function chunkPath(base: string, generation: number, n: number): string {
  return path.join(generationDir(base, generation), 'chunks', `${String(n).padStart(6, '0')}.gz`);
}

/** Generaciones existentes de una parte, de la más antigua a la más reciente. */
export function generationsOf(base: string): number[] {
  let entries: string[];
  try {
    entries = fs.readdirSync(base);
  } catch {
    return [];
  }
  // El filtro de tres dígitos hacía invisible la generación 1000 en adelante: `latestGeneration`
  // habría devuelto una anterior y se habría copiado encima de ella.
  return entries
    .filter((e) => /^gen-\d+$/.test(e))
    .map((e) => Number(e.slice(4)))
    .filter((n) => Number.isInteger(n))
    .sort((a, b) => a - b);
}

export function latestGeneration(base: string): number {
  const all = generationsOf(base);
  return all.length ? all[all.length - 1] : 0;
}
