import * as fs from 'fs';
import { generationsOf, readJson, statePath, type PartState, type SessionMeta } from './vault';

/**
 * Lectura de los JSON del almacén con caché por `mtime` y tamaño. Con miles de partes, releer y
 * parsear un `gen.json` por parte en cada refresco es casi todo el coste; un `stat` lo evita.
 * Lo devuelto es compartido: quien quiera modificarlo tiene que copiarlo antes.
 */
interface CachedReader<T> {
  (file: string): Readonly<T> | undefined;
  /** Para quien acaba de escribir el fichero: ahorra releerlo, y no depende de que la fecha cambie. */
  remember(file: string, value: T): void;
}

function cachedReader<T>(): CachedReader<T> {
  const cache = new Map<string, { mtimeMs: number; size: number; value: T | undefined }>();
  const read = (file: string): Readonly<T> | undefined => {
    let st: fs.Stats;
    try {
      st = fs.statSync(file);
    } catch {
      cache.delete(file);
      return undefined;
    }
    const hit = cache.get(file);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) {
      return hit.value;
    }
    const value = readJson<T>(file);
    cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, value });
    return value;
  };
  const remember = (file: string, value: T): void => {
    const st = fs.statSync(file);
    cache.set(file, { mtimeMs: st.mtimeMs, size: st.size, value });
  };
  return Object.assign(read, { remember });
}

export const readStateCached = cachedReader<PartState>();

/** Las versiones que se pueden restaurar, de la más reciente a la más antigua. */
export function readableVersions(base: string): Readonly<PartState>[] {
  const all: Readonly<PartState>[] = [];
  for (const generation of generationsOf(base).reverse()) {
    try {
      const state = readStateCached(statePath(base, generation));
      if (state && state.copiedBytes > 0) {
        all.push(state);
      }
    } catch {
      /* ilegible: quedan las demás */
    }
  }
  // Una copia cortada a medias solo cuenta si no hay nada mejor.
  const whole = all.filter((s) => !s.unverified);
  return whole.length ? whole : all;
}

/**
 * La más reciente de ellas. No siempre es la última carpeta: si el disco se llenó justo al abrir
 * una versión nueva, esa está vacía y la buena es la anterior.
 */
export function latestReadable(base: string): Readonly<PartState> | undefined {
  return readableVersions(base)[0];
}
export const readMetaCached = cachedReader<SessionMeta>();
