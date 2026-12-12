import * as fs from 'fs';
import * as path from 'path';
import { MEMORY_ID } from '../core/discover';
import { LockedError, UNKNOWN_OWNER } from '../core/lock';
import { claudeProjectsDir, codexSessionsDir, isSessionId } from '../core/paths';
import { formatBytes, needsBackup } from '../core/status';
import { log } from '../vscode/env';
import type { BackupOutcome, DiscoverRequest, Keeper } from './keeper';

/** Espera tras el último cambio antes de copiar. */
export const DEFAULT_QUIET_MS = 5000;
/**
 * Tope duro: por mucha actividad que siga llegando, se copia igualmente pasado este tiempo.
 *
 * Sin él, el temporizador se reiniciaba en cada evento y una sesión activa —que escribe cada
 * pocos segundos— **no se copiaba nunca** mientras estuviera trabajando: medido, cero copias
 * durante la actividad, y lo único que protegía era el temporizador de respaldo. La ficha
 * promete copiar mientras las sesiones cambian, así que esto es la garantía que la sostiene.
 */
export const DEFAULT_MAX_WAIT_MS = 60_000;
/** Red de seguridad para sistemas donde `fs.watch` no da eventos (unidades de red, contenedores). */
export const DEFAULT_INTERVAL_MS = 3 * 60 * 1000;
/** Con el vigilante en marcha, cada cuánto se repasa todo por si se perdió algún evento. */
export const DEFAULT_FULL_SCAN_MS = 15 * 60 * 1000;
/** Un cambio pequeño espera a que se junten más, pero nunca más allá del tope duro. */
export const MIN_DELTA_BYTES = 64 * 1024;
/** Espera tras encontrar el almacén ocupado por otra ventana. */
const LOCKED_RETRY_MS = 15_000;

export interface AutoBackupOptions {
  readonly quietMs?: number;
  readonly maxWaitMs?: number;
  readonly intervalMs?: number;
  readonly fullScanMs?: number;
  readonly minDeltaBytes?: number;
}

export interface AutoBackupHooks {
  /** Qué se ha copiado, para refrescar solo eso. Sin `only`, se ha repasado todo. */
  readonly onDone: (request: DiscoverRequest) => void;
  /** Para los avisos (espacio, credenciales): quien pinta decide cómo. */
  readonly onOutcome: (outcome: BackupOutcome) => void;
}

/** Lo que ha cambiado desde la última copia. */
interface Batch {
  readonly keys: Set<string>;
  codex: boolean;
  /** No se sabe qué ha cambiado: hay que mirarlo todo. */
  all: boolean;
  /** Momento del primer cambio: la base del tope duro. */
  since: number;
}

function emptyBatch(): Batch {
  return { keys: new Set(), codex: false, all: false, since: 0 };
}

/** ¿A qué sesión pertenece una ruta relativa a la carpeta de proyectos? */
export function keyOfChange(name: string): string | undefined {
  const [slug, entry, ...rest] = name.split(/[\\/]/);
  if (!slug || !entry) {
    return undefined;
  }
  if (entry === MEMORY_ID) {
    return `${slug}/${MEMORY_ID}`;
  }
  const id = !rest.length && entry.endsWith('.jsonl') ? entry.slice(0, -'.jsonl'.length) : entry;
  return isSessionId(id) ? `${slug}/${id}` : undefined;
}

/**
 * Vigilancia continua: copia lo que cambia sin que nadie pulse nada. Es lo único que separa a
 * SessionKeeper de un script, y por eso es la función de pago.
 *
 * `fs.watch` recursivo sobre la carpeta de proyectos (el watcher de VS Code no observa fuera
 * del espacio de trabajo), con tope duro y un temporizador de respaldo. De cada cambio se
 * apunta a qué sesión pertenece y solo se mira esa. Ningún fallo del vigilante puede tumbar el
 * host de extensiones ni dejar de reintentar.
 */
export class AutoBackup {
  private readonly watchers = new Map<string, fs.FSWatcher>();
  private timer: NodeJS.Timeout | undefined;
  private pending: NodeJS.Timeout | undefined;
  private retry: NodeJS.Timeout | undefined;
  private running = false;
  private stopped = false;
  private lockWarned = false;
  private lastFull = 0;
  private batch = emptyBatch();

  private readonly quietMs: number;
  private readonly maxWaitMs: number;
  private readonly intervalMs: number;
  private readonly fullScanMs: number;
  private readonly minDeltaBytes: number;

  constructor(
    private readonly keeper: () => Keeper,
    private readonly hooks: AutoBackupHooks,
    options: AutoBackupOptions = {},
  ) {
    this.quietMs = options.quietMs ?? DEFAULT_QUIET_MS;
    this.maxWaitMs = options.maxWaitMs ?? DEFAULT_MAX_WAIT_MS;
    this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
    this.fullScanMs = options.fullScanMs ?? DEFAULT_FULL_SCAN_MS;
    this.minDeltaBytes = options.minDeltaBytes ?? MIN_DELTA_BYTES;
  }

  start(): void {
    this.stopped = false;
    this.armWatchers();
    this.timer = setInterval(() => this.tick(), this.intervalMs);
    this.mark((b) => (b.all = true));
  }

  stop(): void {
    this.stopped = true;
    for (const watcher of this.watchers.values()) {
      watcher.close();
    }
    this.watchers.clear();
    clearInterval(this.timer);
    clearTimeout(this.pending);
    clearTimeout(this.retry);
    this.timer = undefined;
    this.pending = undefined;
    this.retry = undefined;
  }

  dispose(): void {
    this.stop();
  }

  private armWatchers(): void {
    if (this.stopped) {
      return;
    }
    const keeper = this.keeper();
    this.arm(claudeProjectsDir(keeper.env, keeper.claudeHomeOverride), (name) => {
      if (name === undefined) {
        // Windows avisa así cuando se le desborda la cola: algo ha cambiado y no dice qué.
        this.mark((b) => (b.all = true));
        return;
      }
      const key = keyOfChange(name);
      if (key) {
        this.mark((b) => b.keys.add(key));
      }
    });
    if (keeper.includesCodex) {
      this.arm(codexSessionsDir(keeper.env), () => this.mark((b) => (b.codex = true)));
    }
  }

  private arm(root: string, onChange: (name: string | undefined) => void): void {
    if (this.watchers.has(root)) {
      return;
    }
    if (!watchTargetExists(root)) {
      // La carpeta puede aparecer más tarde (primera sesión, disco montado después): se
      // reintenta en vez de quedarse ciego para siempre.
      this.scheduleRetry(`${root} does not exist yet`);
      return;
    }
    try {
      const watcher = fs.watch(root, { recursive: true, persistent: false }, (_event, name) =>
        onChange(name ? String(name) : undefined),
      );
      // Un 'error' sin oyente en un EventEmitter LANZA, y aquí eso sería dentro del host de
      // extensiones. Ocurre de verdad en unidades de red y carpetas sincronizadas.
      watcher.on('error', (err) => {
        watcher.close();
        this.watchers.delete(root);
        this.scheduleRetry(err instanceof Error ? err.message : String(err));
      });
      this.watchers.set(root, watcher);
      log(`auto: watching ${root}`);
    } catch (err) {
      this.scheduleRetry(err instanceof Error ? err.message : String(err));
    }
  }

  private scheduleRetry(reason: string): void {
    if (this.stopped || this.retry) {
      return;
    }
    log(`auto: no watcher (${reason}); trying again in 1 min, the timer keeps working meanwhile`);
    this.retry = setTimeout(() => {
      this.retry = undefined;
      this.armWatchers();
    }, 60_000);
  }

  private tick(): void {
    // Con el vigilante sano, repasar miles de ficheros cada tres minutos no aporta nada.
    if (this.watchers.size && Date.now() - this.lastFull < this.fullScanMs) {
      return;
    }
    this.mark((b) => (b.all = true));
  }

  private mark(change: (batch: Batch) => void): void {
    if (this.stopped) {
      return;
    }
    change(this.batch);
    this.batch.since ||= Date.now();
    // Durante una copia solo se apunta: al terminar se programa la siguiente. Perder estos
    // avisos dejaba el último cambio de una sesión sin copiar hasta el temporizador.
    if (!this.running) {
      this.schedule(this.quietMs);
    }
  }

  /**
   * Agrupa la ráfaga, pero con tope: se espera a que se calme, y si la actividad no para, se
   * copia igualmente al cumplirse `maxWaitMs` desde el primer cambio.
   */
  private schedule(delay: number): void {
    const left = this.batch.since + this.maxWaitMs - Date.now();
    clearTimeout(this.pending);
    this.pending = setTimeout(() => {
      this.pending = undefined;
      void this.run();
    }, Math.max(0, Math.min(delay, left)));
  }

  private async run(): Promise<void> {
    if (this.running || this.stopped) {
      return;
    }
    this.running = true;
    const batch = this.batch;
    this.batch = emptyBatch();
    let retryIn = this.quietMs;
    try {
      if (!(await this.copy(batch))) {
        this.giveBack(batch);
        retryIn = Infinity; // poca cosa: se espera al tope
      }
      this.lockWarned = false;
    } catch (err) {
      if (err instanceof LockedError) {
        // Otra ventana está copiando: es normal, y avisar en cada ciclo llenaría el registro.
        if (!this.lockWarned) {
          this.lockWarned = true;
          log(`auto: ${err.message}`);
        }
        this.giveBack(batch);
        this.batch.since = Date.now();
        retryIn = LOCKED_RETRY_MS;
      } else {
        // Sin devolver el lote: un error que se repite entraría en bucle. Lo recoge el repaso.
        this.lastFull = 0;
        log(`auto ERROR: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      this.running = false;
    }
    if (!this.stopped && this.batch.since) {
      this.schedule(retryIn);
    }
  }

  private giveBack(batch: Batch): void {
    for (const key of batch.keys) {
      this.batch.keys.add(key);
    }
    this.batch.codex ||= batch.codex;
    this.batch.all ||= batch.all;
    this.batch.since = batch.since;
  }

  /** Copia lo del lote. Devuelve falso si es tan poco que compensa esperar a que haya más. */
  private async copy(batch: Batch): Promise<boolean> {
    const keeper = this.keeper();
    const request: DiscoverRequest = batch.all ? {} : { only: batch.keys, codex: batch.codex };
    const { views } = await keeper.discover(request);
    if (batch.all) {
      this.lastFull = Date.now();
    }
    const due = views.filter((v) => needsBackup(v.status));
    if (!due.length || this.stopped) {
      return true;
    }
    const delta = due.reduce((n, v) => n + v.status.pendingBytes, 0);
    if (!batch.all && delta < this.minDeltaBytes && Date.now() - batch.since < this.maxWaitMs) {
      return false;
    }

    const outcome = await keeper.backup(
      due.map((v) => v.session),
      { isCancelled: () => this.stopped },
    );
    log(`auto: ${outcome.sessions} sessions, ${formatBytes(outcome.bytesCopied)}`);
    for (const failure of outcome.errors) {
      log(`auto ERROR: ${failure}`);
    }
    if (outcome.stopped === 'lock') {
      // Nos han relevado a media copia: lo que falte se reintenta como si hubiera estado ocupado.
      throw new LockedError(UNKNOWN_OWNER);
    }
    if (!this.stopped) {
      this.hooks.onOutcome(outcome);
      this.hooks.onDone(request);
    }
    return true;
  }
}

/** ¿Existe la carpeta que hay que vigilar? Se consulta antes de armar el vigilante. */
export function watchTargetExists(root: string): boolean {
  try {
    return fs.statSync(path.resolve(root)).isDirectory();
  } catch {
    return false;
  }
}
