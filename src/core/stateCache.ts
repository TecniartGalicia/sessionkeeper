import * as fs from 'fs';
import { readJson, type PartState, type SessionMeta } from './vault';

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
export const readMetaCached = cachedReader<SessionMeta>();
