import * as fs from 'fs';
import * as path from 'path';
import { claudeHome, type Env } from './paths';

export interface RetentionSetting {
  /** Días declarados, o `undefined` si nadie lo ha puesto (entonces rige el valor por defecto). */
  readonly days?: number;
  readonly source: 'settings.json' | 'settings.local.json' | 'default';
}

/** El valor por defecto documentado por Anthropic. Mínimo 1: `0` es un error de validación. */
export const DEFAULT_CLEANUP_DAYS = 30;
export const MIN_CLEANUP_DAYS = 1;
/** Lo que se escribe para "desactivar" la limpieza sin romper la validación (~100 años). */
export const DISABLE_CLEANUP_DAYS = 36500;

export function readRetention(env: Env, homeOverride?: string): RetentionSetting {
  const home = claudeHome(env, homeOverride);
  for (const file of ['settings.local.json', 'settings.json'] as const) {
    try {
      const raw = JSON.parse(fs.readFileSync(path.join(home, file), 'utf8')) as {
        cleanupPeriodDays?: unknown;
      };
      if (typeof raw.cleanupPeriodDays === 'number') {
        return { days: raw.cleanupPeriodDays, source: file };
      }
    } catch {
      /* si no existe o no parsea, se sigue buscando */
    }
  }
  return { source: 'default' };
}
