import * as fs from 'fs';
import * as path from 'path';
import { generationState, readChunk } from './backup';
import type { Breathe } from './breathe';
import { isMemory, MAIN_REL, type DiscoveredSession } from './discover';
import { readRange, sha256 } from './hash';
import { t } from './i18n';
import { canonicalPartPath, claudeLiveSessionsDir, type Env } from './paths';
import { latestReadable } from './stateCache';
import { DIR_MODE, FILE_MODE, latestGeneration, partDir, writeAtomic } from './vault';

export interface LiveCheck {
  readonly live: boolean;
  readonly reason: string;
}

/**
 * ¿Hay un proceso usando esta sesión ahora mismo?
 *
 * Windows no bloquea nada: un `.jsonl` abierto en modo añadir se puede sobrescribir,
 * renombrar o borrar sin error, y el agente sigue escribiendo contra un fichero huérfano
 * hasta que falla en silencio (hallazgo T-4). Además, de los ficheros de pid que deja
 * Claude Code, la mayoría están obsoletos, así que "existe el fichero" no vale como prueba.
 *
 * Regla: ante la duda, se considera VIVA. Un falso positivo cuesta un aviso; un falso
 * negativo cuesta el trabajo del usuario.
 */
export function isSessionLive(env: Env, sessionId: string, homeOverride?: string): LiveCheck {
  const dir = claudeLiveSessionsDir(env, homeOverride);
  let entries: string[];
  try {
    entries = fs.readdirSync(dir);
  } catch (err) {
    // Sin registro no se puede afirmar que esté muerta: otro CLAUDE_CONFIG_DIR, la app de
    // escritorio o una versión que no escribe pids darían "muerta" y dejarían restaurar
    // encima de una sesión en marcha. Ante la duda, VIVA.
    const missing = (err as NodeJS.ErrnoException).code === 'ENOENT';
    return missing
      ? { live: false, reason: t('there is no register of running sessions') }
      : { live: true, reason: t('the register of running sessions could not be read') };
  }

  for (const name of entries) {
    if (!name.endsWith('.json')) {
      continue;
    }
    let data: { pid?: number; sessionId?: string } | undefined;
    try {
      data = JSON.parse(fs.readFileSync(path.join(dir, name), 'utf8'));
    } catch {
      continue;
    }
    if (data?.sessionId !== sessionId || typeof data.pid !== 'number') {
      continue;
    }
    try {
      process.kill(data.pid, 0);
      return { live: true, reason: t('process {0} is still running', data.pid) };
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'EPERM') {
        return { live: true, reason: t('process {0} exists (no permission to check it)', data.pid) };
      }
      // ESRCH: el pid ya no existe → el fichero es un resto.
    }
  }
  return { live: false, reason: t('no running process uses this session') };
}

export type RestoreMode = 'canonical' | 'sidecar';

export interface RestorePlan {
  readonly rel: string;
  readonly target: string;
  readonly mode: RestoreMode;
  readonly generation: number;
  readonly bytes: number;
  /** Hay algo en el sitio original. */
  readonly exists: boolean;
  /** Y es byte a byte lo mismo que la copia: no hay nada que escribir. */
  readonly identical: boolean;
  /** Hay una copia más reciente, pero está dañada o a medias: esta es la anterior. */
  readonly outdated: boolean;
}

export interface RestoreOptions {
  /** Sobrescribir la ruta original aunque exista. Exige confirmación explícita arriba. */
  readonly overwrite?: boolean;
  /** Destino alternativo; si no se indica, se usa la ruta original de la parte. */
  readonly targetRoot?: string;
  /** Versión de la transcripción principal; si no se indica, la última. */
  readonly mainGeneration?: number;
  /** Si se pasa, se vuelve a comprobar aquí que la sesión no esté viva (no solo en la UI). */
  readonly env?: Env;
  readonly claudeHome?: string;
  readonly breathe?: Breathe;
}

function sidecarOf(target: string): string {
  const ext = path.extname(target);
  return `${target.slice(0, target.length - ext.length)}.restored${ext}`;
}

function originalTarget(session: DiscoveredSession, rel: string, knownPath: string, options: RestoreOptions): string {
  if (options.targetRoot) {
    const target = path.resolve(options.targetRoot, ...rel.split('/'));
    const inside = path.relative(path.resolve(options.targetRoot), target);
    if (!inside || inside.startsWith('..') || path.isAbsolute(inside)) {
      throw new Error(`unsafe path in the vault: ${rel}`);
    }
    return target;
  }
  return options.env ? canonicalPartPath(options.env, session, rel, options.claudeHome) : knownPath;
}

/** ¿Lo que hay en disco es ya lo mismo que la copia? Se compara con las huellas, sin descomprimir. */
async function sameAsCopy(
  target: string,
  copy: ReturnType<typeof generationState>,
  breathe?: Breathe,
): Promise<boolean> {
  try {
    if (fs.statSync(target).size !== copy.state.copiedBytes) {
      return false;
    }
    for (const chunk of copy.chunks) {
      if (sha256(readRange(target, chunk.from, chunk.to - chunk.from)) !== chunk.sha256) {
        return false;
      }
      await breathe?.();
    }
    return true;
  } catch {
    return false;
  }
}

/** Qué se escribiría y dónde, sin tocar nada. */
export async function planRestore(
  vaultRoot: string,
  session: DiscoveredSession,
  options: RestoreOptions = {},
): Promise<RestorePlan[]> {
  const plans: RestorePlan[] = [];
  for (const part of session.parts) {
    await options.breathe?.();
    if (!latestReadable(partDir(vaultRoot, session, part.rel))) {
      // Aún no se ha copiado (o está vacía): no hay nada que devolver, y no es motivo para
      // dejar sin restaurar todo lo demás.
      continue;
    }
    const generation = part.rel === MAIN_REL ? options.mainGeneration : undefined;
    const copy = generationState(vaultRoot, session, part.rel, generation);
    const original = originalTarget(session, part.rel, part.path, options);
    const exists = fs.existsSync(original);
    const identical = exists && (await sameAsCopy(original, copy, options.breathe));
    const useSidecar = exists && !identical && !options.overwrite;
    plans.push({
      rel: part.rel,
      target: useSidecar ? sidecarOf(original) : original,
      mode: useSidecar ? 'sidecar' : 'canonical',
      generation: copy.state.generation,
      bytes: copy.state.copiedBytes,
      exists,
      identical,
      outdated: generation === undefined && latestGeneration(copy.base) > copy.state.generation,
    });
  }
  if (!plans.length || (!isMemory(session) && !plans.some((p) => p.rel === MAIN_REL))) {
    throw new Error(t('There is no copy of {0}.', session.sessionId));
  }
  return plans;
}

export interface RestoreResult {
  readonly rel: string;
  readonly target: string;
  readonly bytes: number;
  readonly mode: RestoreMode;
  readonly backedUpTo?: string;
}

/**
 * Restaura una sesión completa desde el almacén. Devuelve solo lo que ha escrito: lo que ya
 * estaba igual en el disco se deja como está.
 *
 * Garantías: (a) nunca se escribe encima de un fichero existente sin haber guardado antes
 * una copia byte a byte en `_pre-restore/`; (b) el destino se sustituye con un `rename`, de
 * forma que si otro proceso lo tiene abierto la operación falla en vez de destruirlo;
 * (c) restaurar fuera de la ruta canónica deja un duplicado, y un duplicado hace que
 * `claude --resume <id>` responda "not found" — quien llama debe avisar de eso.
 */
export async function restoreSession(
  vaultRoot: string,
  session: DiscoveredSession,
  options: RestoreOptions = {},
): Promise<RestoreResult[]> {
  const refuseIfLive = (): void => {
    if (options.env && isSessionLive(options.env, session.sessionId, options.claudeHome).live) {
      throw new Error(
        t('The session is running: close it before restoring (writing over it loses whatever the agent writes next).'),
      );
    }
  };
  refuseIfLive();

  const plans = (await planRestore(vaultRoot, session, options)).filter((p) => !p.identical);

  // Fase 1: leer y verificar TODAS las partes antes de tocar el disco del usuario. Si una
  // copia está corrupta, no se ha escrito nada todavía y no queda nada a medias. Trozo a
  // trozo: una sesión de 500 MB no puede pasar entera por la memoria del editor.
  for (const plan of plans) {
    const copy = generationState(vaultRoot, session, plan.rel, plan.generation);
    for (const chunk of copy.chunks) {
      await readChunk(copy.base, copy.state, chunk);
      await options.breathe?.();
    }
  }
  // Verificar una sesión grande lleva su tiempo: puede haberse abierto mientras tanto.
  refuseIfLive();

  const results: RestoreResult[] = [];
  for (const plan of plans) {
    let backedUpTo: string | undefined;
    if (fs.existsSync(plan.target)) {
      backedUpTo = path.join(
        vaultRoot,
        '_pre-restore',
        session.sessionId,
        `${Date.now()}-${results.length}-${path.basename(plan.target)}`,
      );
      fs.mkdirSync(path.dirname(backedUpTo), { recursive: true, mode: DIR_MODE });
      fs.copyFileSync(plan.target, backedUpTo, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(backedUpTo, FILE_MODE);
    }

    // Temporal + rename: nunca hay un instante en el que el destino esté borrado o a medias.
    // Y si otro proceso tiene el fichero abierto, en Windows el rename falla — que es justo lo
    // que queremos: mejor un error que destruir el trabajo de una sesión viva.
    fs.mkdirSync(path.dirname(plan.target), { recursive: true });
    const tmp = `${plan.target}.sk-restore-${process.pid}`;
    const copy = generationState(vaultRoot, session, plan.rel, plan.generation);
    try {
      const fd = fs.openSync(tmp, 'w', FILE_MODE);
      try {
        for (const chunk of copy.chunks) {
          fs.writeFileSync(fd, await readChunk(copy.base, copy.state, chunk));
          await options.breathe?.();
        }
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(tmp, plan.target);
    } catch (err) {
      fs.rmSync(tmp, { force: true });
      throw err;
    }

    results.push({ rel: plan.rel, target: plan.target, bytes: plan.bytes, mode: plan.mode, backedUpTo });
  }

  return results;
}

/** Documento que acompaña al almacén: cómo recuperar sin la extensión y sin nosotros. */
export function restoreDocs(): string {
  return [
    '# Recovering your sessions without SessionKeeper',
    '',
    'The vault is an open format. Each part of each session lives in:',
    '',
    '```',
    '<vault>/<host>/<provider>/<project>/<session>/parts/<part>/gen-NNN/',
    '    gen.json          # chunk order, sizes and sha256',
    '    chunks/000001.gz  # chunks, in order, compressed with gzip',
    '```',
    '',
    'A new `gen-NNN` is opened whenever a file changes in any way other than growing; the older',
    'ones are kept. `meta.json`, next to `parts/`, says which project and session it is and where',
    'each file used to be. A `memory` folder in the place of a session is the project memory.',
    '',
    'The script next to this file does everything, with Node.js 18 or later and nothing else:',
    '',
    '```bash',
    'node restore.mjs <folder-with-this-file> <destination>        # latest version of everything',
    'node restore.mjs <folder-with-this-file> <destination> --all  # every version kept',
    '```',
    '',
    'By hand: decompress the chunks **in numerical order** and join them:',
    '',
    '```bash',
    'cd <...>/gen-001/chunks',
    'for f in $(ls *.gz | sort); do gunzip -c "$f"; done > session.jsonl',
    '```',
    '',
    'Check the result against the `sha256` values in `gen.json`. Restoring and exporting are free',
    'forever and need neither a licence nor the extension.',
    '',
  ].join('\n');
}

export function writeRestoreDocs(vaultRoot: string): void {
  writeAtomic(path.join(vaultRoot, 'RESTORE.md'), restoreDocs());
}
