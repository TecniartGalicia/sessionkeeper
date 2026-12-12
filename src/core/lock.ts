import * as fs from 'fs';
import * as path from 'path';
import { t } from './i18n';
import { CorruptJsonError, readJson, sleepBusy, writeAtomic } from './vault';

/**
 * Lock del almacén entre ventanas de VS Code.
 *
 * Un lock que solo guarda el pid es exactamente lo que produce los ficheros obsoletos que
 * deja Claude Code en `~/.claude/sessions` (39 de 48 medidos): tras un cierre brusco, o el
 * almacén queda bloqueado para siempre, o un pid reutilizado hace creer que hay dueño vivo.
 * Por eso se guarda además un latido: si lleva parado más que `STALE_MS`, se toma el relevo.
 */
export const STALE_MS = 10 * 60 * 1000;

interface LockData {
  readonly pid: number;
  readonly host: string;
  readonly takenAt: string;
  heartbeatMs: number;
}

export interface VaultLock {
  /** Renueva el latido. Falso si otra ventana nos ha relevado: hay que dejar de escribir. */
  heartbeat(): boolean;
  release(): void;
}

export class LockedError extends Error {
  constructor(public readonly owner: LockData) {
    super(t('Another window is using the vault right now (pid {0} on {1}). Try again in a moment.', owner.pid, owner.host));
    this.name = 'LockedError';
  }
}

/** Un `.lock` ilegible tan reciente puede ser el de alguien que lo está escribiendo ahora. */
const UNREADABLE_GRACE_MS = 60_000;
/** Un relevo dura milisegundos: más viejo que esto es que quien lo hacía murió a la mitad. */
const TAKEOVER_STALE_MS = 30_000;

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** Lo que da Windows en vez de EEXIST o ENOENT mientras otro está borrando ese mismo fichero. */
function isBusy(err: unknown): boolean {
  return ['EPERM', 'EACCES', 'EBUSY'].includes((err as NodeJS.ErrnoException).code ?? '');
}

/** Creación exclusiva. Falso si ya existe. */
function createExclusive(file: string, body: string): boolean {
  let fd: number | undefined;
  for (let attempt = 1; fd === undefined; attempt++) {
    try {
      fd = fs.openSync(file, 'wx');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'EEXIST') {
        return false;
      }
      // Si no se pasa en unas centésimas no era eso: la carpeta no deja escribir, y hay que decirlo.
      if (!isBusy(err) || attempt === 5) {
        throw err;
      }
      sleepBusy(10 * attempt);
    }
  }
  try {
    fs.writeFileSync(fd, body);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  return true;
}

/** Antigüedad de un fichero; infinita si no existe. */
function ageOf(file: string): number {
  try {
    return Date.now() - fs.statSync(file).mtimeMs;
  } catch {
    return Infinity;
  }
}

export const UNKNOWN_OWNER: LockData = { pid: 0, host: '?', takenAt: '', heartbeatMs: 0 };

/** Quién tiene el lock de verdad, o nadie si está libre, abandonado o ilegible desde hace rato. */
function currentOwner(file: string, now: number): LockData | undefined {
  let current: LockData | undefined;
  try {
    current = readJson<LockData>(file);
  } catch (err) {
    if (err instanceof CorruptJsonError) {
      return ageOf(file) < UNREADABLE_GRACE_MS ? UNKNOWN_OWNER : undefined;
    }
    if (isBusy(err)) {
      return UNKNOWN_OWNER; // alguien lo está soltando o renovando en este instante
    }
    throw err;
  }
  // El nuestro no cuenta: dentro de la ventana ya hay turno, así que es un resto con un pid
  // que el sistema ha vuelto a repartir.
  if (!current || current.pid === process.pid) {
    return undefined;
  }
  return now - current.heartbeatMs < STALE_MS && alive(current.pid) ? current : undefined;
}

export function acquireLock(vaultRoot: string, host: string, now = Date.now()): VaultLock {
  const file = path.join(vaultRoot, '.lock');
  const data: LockData = { pid: process.pid, host, takenAt: new Date(now).toISOString(), heartbeatMs: now };
  const body = JSON.stringify(data, null, 2);

  // Creación exclusiva: leer y luego escribir dejaba una ventana en la que dos procesos que
  // arrancan a la vez se llevaban los dos el lock.
  if (createExclusive(file, body)) {
    return makeLock(file, data);
  }
  const owner = currentOwner(file, now);
  if (owner) {
    throw new LockedError(owner);
  }

  // Está abandonado. Al volver a abrir VS Code tras una caída arrancan varias ventanas a la vez
  // y todas lo ven así: el relevo lo hace solo quien consiga crear este otro fichero, y mira de
  // nuevo el lock con él en la mano, por si otra acaba de relevarlo.
  const takeover = `${file}.takeover`;
  const age = ageOf(takeover);
  if (age !== Infinity && age > TAKEOVER_STALE_MS) {
    fs.rmSync(takeover, { force: true });
  }
  if (!createExclusive(takeover, body)) {
    throw new LockedError(UNKNOWN_OWNER);
  }
  try {
    const again = currentOwner(file, Date.now());
    if (again) {
      throw new LockedError(again);
    }
    fs.rmSync(file, { force: true });
    if (!createExclusive(file, body)) {
      throw new LockedError(UNKNOWN_OWNER);
    }
  } finally {
    fs.rmSync(takeover, { force: true });
  }
  return makeLock(file, data);
}

function makeLock(file: string, data: LockData): VaultLock {
  const isOurs = (): boolean => {
    try {
      const owner = readJson<LockData>(file);
      return owner?.pid === data.pid && owner.takenAt === data.takenAt;
    } catch {
      return true; // no se ha podido leer un instante: no es prueba de que nos hayan relevado
    }
  };
  return {
    heartbeat(): boolean {
      if (!isOurs()) {
        return false;
      }
      try {
        writeAtomic(file, JSON.stringify({ ...data, heartbeatMs: Date.now() }, null, 2));
      } catch {
        /* el siguiente latido lo volverá a intentar: queda mucho para que caduque */
      }
      return true;
    },
    release(): void {
      if (!isOurs()) {
        return;
      }
      try {
        fs.rmSync(file, { force: true });
      } catch {
        /* si ya no está, mejor */
      }
    },
  };
}
