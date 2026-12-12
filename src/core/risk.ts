import { isMemory, type DiscoveredSession } from './discover';
import { DEFAULT_CLEANUP_DAYS, DISABLE_CLEANUP_DAYS, type RetentionSetting } from './retention';
import { needsBackup, type SessionStatus } from './status';

const DAY_MS = 24 * 60 * 60 * 1000;

/** Con cuánta antelación se avisa de que una sesión sin copia entra en la limpieza. */
export const WARN_DAYS = 7;

export interface Watched {
  readonly session: DiscoveredSession;
  readonly status: SessionStatus;
}

/** La limpieza solo la hace Claude Code, y no toca la memoria de los proyectos. */
function canBeCleaned({ session }: Watched): boolean {
  return session.provider === 'claude-code' && session.origin === 'disk' && !isMemory(session);
}

/** Sesiones que ya han superado el plazo: si la limpieza se ejecuta, se van. */
export function pastRetention(views: readonly Watched[], retention: RetentionSetting, now: number): Watched[] {
  const cutoff = now - (retention.days ?? DEFAULT_CLEANUP_DAYS) * DAY_MS;
  return views.filter((v) => canBeCleaned(v) && v.session.lastModified < cutoff);
}

/**
 * Sesiones sin copia al día que entran en la limpieza esta semana (o ya han entrado). Con un
 * plazo muy corto el margen se reduce a la mitad del plazo: si no, estaría avisando siempre.
 */
export function expiringWithoutCopy(views: readonly Watched[], retention: RetentionSetting, now: number): Watched[] {
  const days = retention.days ?? DEFAULT_CLEANUP_DAYS;
  if (days >= DISABLE_CLEANUP_DAYS) {
    return [];
  }
  const cutoff = now - (days - Math.min(WARN_DAYS, days / 2)) * DAY_MS;
  return views.filter((v) => canBeCleaned(v) && needsBackup(v.status) && v.session.lastModified < cutoff);
}
