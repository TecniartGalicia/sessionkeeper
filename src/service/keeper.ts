import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { backupSession, partVersions, rebuildTail, type PartVersion, type SessionResult } from '../core/backup';
import { makeBreather, type Breathe } from '../core/breathe';
import { discoverClaude, discoverCodex, isMemory, MAIN_REL, type DiscoveredSession } from '../core/discover';
import { runDoctor, type Finding } from '../core/doctor';
import { MAX_EXPORT_BYTES, toMarkdown, type ExportResult } from '../core/exporter';
import { readRange } from '../core/hash';
import { t } from '../core/i18n';
import { acquireLock } from '../core/lock';
import { defaultVaultRoot, type Env } from '../core/paths';
import {
  isSessionLive,
  planRestore,
  restoreSession,
  writeRestoreDocs,
  type RestoreOptions,
  type RestorePlan,
  type RestoreResult,
} from '../core/restore';
import { readRetention, type RetentionSetting } from '../core/retention';
import { expiringWithoutCopy } from '../core/risk';
import { scanText, type SecretHit } from '../core/secrets';
import { sessionStatus, type SessionStatus } from '../core/status';
import { readLabelCached } from '../core/title';
import { listVault, mergeWithVault, vaultEntryOf, type VaultEntry } from '../core/vaultIndex';
import {
  assertReadableFormat,
  DIR_MODE,
  effectiveBudget,
  ensureManifest,
  hostId,
  scanVault,
  writeAtomic,
} from '../core/vault';

/** Localiza un fichero de `assets/` tanto en el bundle (`dist/`) como en los tests (`out/`). */
function findAsset(name: string): string | undefined {
  let dir = __dirname;
  for (let i = 0; i < 5; i++) {
    const candidate = path.join(dir, 'assets', name);
    if (fs.existsSync(candidate)) {
      return candidate;
    }
    dir = path.dirname(dir);
  }
  return undefined;
}

export interface KeeperConfig {
  readonly env: Env;
  readonly vaultPath?: string;
  readonly claudeHome?: string;
  readonly includeCodex?: boolean;
  /** Tope del almacén en bytes; 0 = sin tope; sin definir = el del manifiesto o el de serie. */
  readonly maxVaultBytes?: number;
  /** Espacio libre donde está el almacén; se puede sustituir en las pruebas. */
  readonly freeBytes?: (dir: string) => number | undefined;
}

export interface SessionView {
  readonly session: DiscoveredSession;
  readonly status: SessionStatus;
}

export interface DiscoverRequest {
  /** Solo estas sesiones de Claude Code (`<slug>/<id>`), para no recorrerlo todo por un cambio. */
  readonly only?: ReadonlySet<string>;
  /** Con `only`: mirar también las de Codex. */
  readonly codex?: boolean;
}

/** `lock`: otra ventana nos ha dado por muertos y se ha quedado el almacén. */
export type StopReason = 'cancelled' | 'budget' | 'disk' | 'lock';

export interface BackupOutcome {
  readonly sessions: number;
  readonly bytesCopied: number;
  readonly rotated: readonly string[];
  readonly waiting: number;
  readonly secrets: readonly SecretHit[];
  /** Partes que no se pudieron copiar, con su motivo. Se enseñan; nunca se ocultan. */
  readonly errors: readonly string[];
  /** Por qué se paró antes de acabar. Nunca se borra nada para hacer sitio. */
  readonly stopped?: StopReason;
}

export interface BackupProgress {
  readonly done: number;
  readonly total: number;
  readonly session: DiscoveredSession;
  readonly bytes: number;
}

export interface BackupOptions {
  readonly onProgress?: (progress: BackupProgress) => void;
  readonly isCancelled?: () => boolean;
}

/**
 * Caché de tamaño del almacén, compartida entre instancias de `Keeper`.
 *
 * Medir el almacén paseándolo entero costaba 250 ms con 20 sesiones y se proyectaba a más de
 * 20 s con un almacén grande — en cada ciclo de la vigilancia, dos veces (también se barrían
 * los temporales). Ahora el paseo completo se hace una vez y luego se va sumando lo copiado.
 */
const vaultSizeCache = new Map<string, { bytes: number; at: number }>();
const VAULT_SIZE_TTL_MS = 60 * 60 * 1000;
/** Almacenes ya preparados en esta sesión (temporales barridos, documentos escritos). */
const prepared = new Set<string>();

/** Por debajo de esto no se sigue copiando: un disco lleno rompe cosas peores que una copia. */
export const MIN_FREE_BYTES = 1024 * 1024 * 1024;
/** Cada cuánto se vuelve a mirar el espacio libre mientras se copia. */
const FREE_CHECK_BYTES = 64 * 1024 * 1024;
const HEARTBEAT_MS = 5000;
/** Tope por copia de lo que se relee buscando credenciales: es un aviso, no una auditoría. */
const SECRETS_PER_PART = 1024 * 1024;
const SECRETS_PER_RUN = 32 * 1024 * 1024;

/**
 * Turno por almacén dentro de esta ventana. El lock distingue procesos, no tareas: la copia
 * manual y la vigilancia continua son el mismo proceso y se pisarían el estado.
 */
const turns = new Map<string, Promise<unknown>>();

async function takeTurn<T>(root: string, work: () => Promise<T>): Promise<T> {
  const previous = turns.get(root) ?? Promise.resolve();
  const mine = previous.then(work, work);
  const settled = mine.catch(() => undefined);
  turns.set(root, settled);
  try {
    return await mine;
  } finally {
    if (turns.get(root) === settled) {
      turns.delete(root);
    }
  }
}

/** Espacio libre, o `undefined` si el sistema de ficheros no lo dice (algunas unidades de red). */
function freeBytes(dir: string): number | undefined {
  try {
    const st = fs.statfsSync(dir);
    return st.blocks > 0 ? st.bavail * st.bsize : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Orquesta el trabajo real. No conoce `vscode`: recibe un `Env` y devuelve datos, para que
 * la capa de UI solo tenga que pintar y pedir confirmaciones.
 */
export class Keeper {
  constructor(private readonly config: KeeperConfig) {}

  get env(): Env {
    return this.config.env;
  }

  get claudeHomeOverride(): string | undefined {
    return this.config.claudeHome;
  }

  get includesCodex(): boolean {
    return this.config.includeCodex ?? false;
  }

  get vaultRoot(): string {
    const base = this.config.vaultPath?.trim() || defaultVaultRoot(this.config.env);
    return path.join(base, hostId(os.hostname()));
  }

  get retention(): RetentionSetting {
    return readRetention(this.config.env, this.config.claudeHome);
  }

  async discover(request: DiscoverRequest = {}): Promise<{ views: SessionView[]; warnings: string[] }> {
    const breathe = makeBreather();
    const { only } = request;
    const root = this.vaultRoot;

    const claude = await discoverClaude(this.config.env, this.config.claudeHome, { breathe, only });
    const codex =
      this.includesCodex && (!only || request.codex)
        ? await discoverCodex(this.config.env, { breathe })
        : { sessions: [], warnings: [] };
    const onDisk = [...claude.sessions, ...codex.sessions].map(withLabel);

    // Unión origen ∪ almacén: una sesión que ya se borró del disco sigue estando aquí, que
    // es exactamente para lo que existe el producto. Gana la del origen cuando está en las dos.
    const entries = only
      ? onDisk.map((s) => vaultEntryOf(root, s)).filter((e): e is VaultEntry => e !== undefined)
      : await listVault(root, breathe);
    const all = await mergeWithVault(onDisk, entries, breathe);
    all.sort((a, b) => b.lastModified - a.lastModified);

    const warnings = [...claude.warnings, ...codex.warnings];
    const views: SessionView[] = [];
    for (const session of all) {
      await breathe();
      views.push({ session, status: await sessionStatus(root, session, breathe, (p) => warnings.push(p)) });
    }
    return { views, warnings };
  }

  /** Copia las sesiones indicadas, cediendo el hilo entre bloques para no congelar el editor. */
  async backup(sessions: readonly DiscoveredSession[], options: BackupOptions = {}): Promise<BackupOutcome> {
    return takeTurn(this.vaultRoot, () => this.backupNow(sessions, options));
  }

  private async backupNow(sessions: readonly DiscoveredSession[], options: BackupOptions): Promise<BackupOutcome> {
    const root = this.vaultRoot;
    fs.mkdirSync(root, { recursive: true, mode: DIR_MODE });
    const manifest = ensureManifest(root, hostId(os.hostname()));
    assertReadableFormat(manifest);
    const budget = effectiveBudget(manifest, this.config.maxVaultBytes);
    const breathe = makeBreather();

    // Dos ventanas de VS Code copiando al mismo almacén se pisarían el estado.
    const lock = acquireLock(root, os.hostname());
    let stopped: StopReason | undefined;
    let beatAt = Date.now();
    const beat = (): void => {
      if (Date.now() - beatAt >= HEARTBEAT_MS) {
        beatAt = Date.now();
        if (!lock.heartbeat()) {
          stopped = 'lock';
        }
      }
    };

    let bytes = 0;
    let waiting = 0;
    let done = 0;
    const errors: string[] = [];
    const rotated: string[] = [];
    const secrets = new Map<string, SecretHit>();

    try {
      await this.prepare(root, breathe);
      let used = await this.vaultBytes();
      let uncheckedBytes = Infinity;

      const stop = (): boolean => {
        if (stopped) {
          return true;
        }
        if (options.isCancelled?.()) {
          stopped = 'cancelled';
        } else if (budget > 0 && used >= budget) {
          // Se para y se avisa. Nunca se borra la última copia de nada para hacer sitio: un
          // producto de copias que borra copias no sirve para nada.
          stopped = 'budget';
        } else if (uncheckedBytes >= FREE_CHECK_BYTES) {
          uncheckedBytes = 0;
          const free = (this.config.freeBytes ?? freeBytes)(root);
          if (free !== undefined && free < MIN_FREE_BYTES) {
            stopped = 'disk';
          }
        }
        return stopped !== undefined;
      };

      let secretsLeft = SECRETS_PER_RUN;
      for (const session of inOrderOfRisk(sessions)) {
        if (stop()) {
          break;
        }
        const report = (): void =>
          options.onProgress?.({ done, total: sessions.length, session, bytes });
        report();

        let result: SessionResult;
        try {
          result = await backupSession(root, session, {
            breathe,
            stop,
            onProgress: () => {
              beat();
              report();
            },
            onStored: (stored) => {
              used += stored;
              uncheckedBytes += stored;
              this.rememberVaultSize(used);
            },
          });
        } catch (err) {
          errors.push(`${session.sessionId}: ${err instanceof Error ? err.message : String(err)}`);
          done++;
          continue;
        }

        bytes += result.bytesCopied;
        for (const part of result.parts) {
          // Un fichero de notas o un diario que se reescribe no es noticia; una transcripción
          // que cambia en vez de crecer, sí.
          if (part.action === 'new-generation' && part.rel.endsWith('.jsonl')) {
            rotated.push(`${session.sessionId} · ${part.rel}: ${part.reason ?? ''}`);
          }
          if (part.action === 'wait') {
            waiting++;
          }
          if (part.action === 'error') {
            errors.push(`${session.sessionId} · ${part.rel}: ${part.reason ?? ''}`);
          }
        }
        secretsLeft -= await this.scanCopied(session, result, secretsLeft, secrets, breathe);
        if (!stopped) {
          done++;
        }
        beat();
      }
    } finally {
      lock.release();
    }

    return { sessions: done, bytesCopied: bytes, rotated, waiting, secrets: [...secrets.values()], errors, stopped };
  }

  /**
   * Una vez por sesión de VS Code, no en cada ciclo, y siempre con el lock cogido: los
   * temporales de otra ventana que está copiando no son restos.
   */
  private async prepare(root: string, breathe: Breathe): Promise<void> {
    if (prepared.has(root)) {
      return;
    }
    const { bytes } = await scanVault(root, { sweepTemp: true, breathe });
    vaultSizeCache.set(root, { bytes, at: Date.now() });
    writeRestoreDocs(root);
    this.writeRestoreScript(root);
    prepared.add(root);
  }

  /**
   * Aviso de credenciales sobre lo que se acaba de copiar, en TODAS las partes (también
   * subagentes y salidas de herramientas, que es justo donde acaba volcado un `.env`).
   * Devuelve cuánto ha leído.
   */
  private async scanCopied(
    session: DiscoveredSession,
    result: SessionResult,
    allowance: number,
    found: Map<string, SecretHit>,
    breathe: Breathe,
  ): Promise<number> {
    let read = 0;
    for (const part of result.parts) {
      const length = Math.min(part.bytesCopied, SECRETS_PER_PART, allowance - read);
      const source = session.parts.find((p) => p.rel === part.rel);
      if (length <= 0 || !source) {
        continue;
      }
      try {
        const from = Math.max(0, fs.statSync(source.path).size - length);
        read += length;
        for (const hit of scanText(readRange(source.path, from, length).toString('utf8'))) {
          found.set(hit.id, { ...hit, count: (found.get(hit.id)?.count ?? 0) + hit.count });
        }
      } catch {
        /* si no se puede releer, no se avisa: el aviso nunca puede romper la copia */
      }
      await breathe();
    }
    return read;
  }

  /** Versiones guardadas de la transcripción, de la más reciente a la más antigua. */
  versions(session: DiscoveredSession): PartVersion[] {
    return isMemory(session) ? [] : partVersions(this.vaultRoot, session, MAIN_REL);
  }

  async planRestore(session: DiscoveredSession, options: RestoreOptions = {}): Promise<RestorePlan[]> {
    return planRestore(this.vaultRoot, session, this.restoreOptions(options));
  }

  async restore(session: DiscoveredSession, options: RestoreOptions = {}): Promise<RestoreResult[]> {
    // La comprobación de "sesión viva" se repite dentro: entre el aviso de la interfaz y el
    // clic de confirmación puede haber pasado cualquier cosa.
    return restoreSession(this.vaultRoot, session, this.restoreOptions(options));
  }

  private restoreOptions(options: RestoreOptions): RestoreOptions {
    return {
      ...options,
      env: this.config.env,
      claudeHome: this.config.claudeHome,
      breathe: options.breathe ?? makeBreather(),
    };
  }

  isLive(session: DiscoveredSession): boolean {
    return isSessionLive(this.config.env, session.sessionId, this.config.claudeHome).live;
  }

  /**
   * Exporta a Markdown: del disco si la sesión sigue ahí (es lo más reciente) y, si no, de la
   * copia. De las de cientos de MB se lee solo el final, que es lo que se busca.
   */
  async export(session: DiscoveredSession, title?: string): Promise<ExportResult> {
    const { data, truncated } = await this.readMainTail(session);
    const start = truncated ? data.indexOf(0x0a) + 1 : 0;
    return toMarkdown(data.subarray(start).toString('utf8'), { title, truncated, breathe: makeBreather() });
  }

  private async readMainTail(session: DiscoveredSession): Promise<{ data: Buffer; truncated: boolean }> {
    const main = session.parts.find((p) => p.rel === MAIN_REL);
    if (!main) {
      throw new Error(t('There is no copy of {0}.', session.sessionId));
    }
    if (!main.gone) {
      try {
        const { size } = fs.statSync(main.path);
        const from = Math.max(0, size - MAX_EXPORT_BYTES);
        return { data: readRange(main.path, from, size - from), truncated: from > 0 };
      } catch {
        /* ha desaparecido desde el último refresco: queda la copia */
      }
    }
    return rebuildTail(this.vaultRoot, session, MAIN_REL, MAX_EXPORT_BYTES);
  }

  async doctor(views: readonly SessionView[]): Promise<{ findings: Finding[]; markdown: string }> {
    return runDoctor({
      env: this.config.env,
      views,
      vaultBytes: await this.vaultBytes(),
      retention: this.retention,
      now: Date.now(),
      homeOverride: this.config.claudeHome,
      breathe: makeBreather(),
    });
  }

  expiringWithoutCopy(views: readonly SessionView[], now = Date.now()): SessionView[] {
    return expiringWithoutCopy(views, this.retention, now);
  }

  /**
   * Tamaño del almacén. Se calcula entero la primera vez (y como muy tarde cada hora) y el
   * resto del tiempo se mantiene sumando lo que se copia.
   */
  async vaultBytes(force = false): Promise<number> {
    const root = this.vaultRoot;
    const cached = vaultSizeCache.get(root);
    if (!force && cached && Date.now() - cached.at < VAULT_SIZE_TTL_MS) {
      return cached.bytes;
    }
    const { bytes } = await scanVault(root, { breathe: makeBreather() });
    vaultSizeCache.set(root, { bytes, at: Date.now() });
    return bytes;
  }

  private rememberVaultSize(bytes: number): void {
    const cached = vaultSizeCache.get(this.vaultRoot);
    vaultSizeCache.set(this.vaultRoot, { bytes, at: cached?.at ?? Date.now() });
  }

  /**
   * Script de recuperación independiente. Va dentro del almacén para que restaurar no
   * dependa nunca de tener la extensión instalada ni una licencia.
   *
   * Vive como fichero del paquete (`assets/restore.mjs`) y no incrustado en el código: un
   * script con expresiones regulares y rutas de Windows dentro de una plantilla pierde las
   * barras invertidas por el camino, y este fichero es justo el que tiene que funcionar el
   * día que todo lo demás falle.
   */
  private writeRestoreScript(root: string): void {
    const source = findAsset('restore.mjs');
    if (!source) {
      return;
    }
    writeAtomic(path.join(root, 'restore.mjs'), fs.readFileSync(source));
  }
}

function withLabel(session: DiscoveredSession): DiscoveredSession {
  const main = session.parts.find((p) => p.rel === MAIN_REL);
  return main && !isMemory(session)
    ? { ...session, ...readLabelCached(main.path, main.mtimeMs, main.size) }
    : session;
}

/**
 * Primero la memoria de los proyectos (poca cosa, e irremplazable) y luego lo más antiguo, que
 * es lo siguiente que se llevaría la limpieza. Si el espacio se acaba a medias, que sea tarde.
 */
function inOrderOfRisk(sessions: readonly DiscoveredSession[]): DiscoveredSession[] {
  return [...sessions].sort(
    (a, b) => Number(isMemory(b)) - Number(isMemory(a)) || a.lastModified - b.lastModified,
  );
}
