import * as fs from 'fs';
import { readRange } from './hash';

/**
 * Cómo reconocer una sesión sin abrirla. Un identificador de ocho letras no le dice nada a
 * nadie; la propia transcripción suele traer el título que enseña la herramienta.
 */
export interface SessionLabel {
  readonly title?: string;
  readonly cwd?: string;
}

const HEAD_BYTES = 64 * 1024;
/** Codex empieza con sus instrucciones, que pueden pasar de 64 KB antes de la primera petición. */
const WIDE_HEAD_BYTES = 512 * 1024;
const TAIL_BYTES = 128 * 1024;
const MAX_TITLE = 90;

interface Line {
  type?: string;
  customTitle?: unknown;
  aiTitle?: unknown;
  lastPrompt?: unknown;
  cwd?: unknown;
  isMeta?: boolean;
  message?: { content?: unknown };
  payload?: { type?: string; role?: string; cwd?: unknown; content?: unknown };
}

function parseLines(buf: Buffer): Line[] {
  const out: Line[] = [];
  for (const raw of buf.toString('utf8').split('\n')) {
    if (!raw.startsWith('{')) {
      continue;
    }
    try {
      out.push(JSON.parse(raw) as Line);
    } catch {
      /* la primera y la última línea de un rango suelen venir cortadas */
    }
  }
  return out;
}

function clean(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const flat = value.replace(/\s+/g, ' ').trim();
  if (!flat) {
    return undefined;
  }
  const chars = [...flat];
  return chars.length > MAX_TITLE ? `${chars.slice(0, MAX_TITLE - 1).join('').trimEnd()}…` : flat;
}

function promptText(content: unknown): string | undefined {
  const texts = typeof content === 'string'
    ? [content]
    : Array.isArray(content)
      ? (content as { text?: unknown }[]).map((b) => b?.text).filter((x): x is string => typeof x === 'string')
      : [];
  // Lo que empieza por una etiqueta (`<command-name>`, `<environment_context>`…) lo mete la
  // herramienta, no la persona.
  return clean(texts.find((x) => x.trim() && !x.trimStart().startsWith('<')));
}

function last(lines: Line[], key: 'customTitle' | 'aiTitle' | 'lastPrompt'): string | undefined {
  for (let i = lines.length - 1; i >= 0; i--) {
    const found = clean(lines[i][key]);
    if (found) {
      return found;
    }
  }
  return undefined;
}

/** Lee solo la cabecera y la cola: una transcripción puede pasar de 300 MB. */
export function readLabel(file: string): SessionLabel {
  let size: number;
  try {
    size = fs.statSync(file).size;
  } catch {
    return {};
  }
  try {
    const label = labelOf(file, size, HEAD_BYTES);
    return label.title || size <= HEAD_BYTES ? label : labelOf(file, size, WIDE_HEAD_BYTES);
  } catch {
    return {};
  }
}

function labelOf(file: string, size: number, headBytes: number): SessionLabel {
  const head = parseLines(readRange(file, 0, Math.min(headBytes, size)));
  const tail = size > headBytes ? parseLines(readRange(file, Math.max(headBytes, size - TAIL_BYTES), TAIL_BYTES)) : [];
  const all = [...head, ...tail];
  let firstPrompt: string | undefined;
  let cwd: string | undefined;
  for (const line of all) {
    cwd ??= typeof line.cwd === 'string' ? line.cwd : typeof line.payload?.cwd === 'string' ? line.payload.cwd : undefined;
    if (!firstPrompt && line.type === 'user' && !line.isMeta) {
      firstPrompt = promptText(line.message?.content);
    }
    if (!firstPrompt && line.payload?.type === 'message' && line.payload.role === 'user') {
      firstPrompt = promptText(line.payload.content);
    }
    if (firstPrompt && cwd) {
      break;
    }
  }

  return { title: last(all, 'customTitle') ?? last(all, 'aiTitle') ?? firstPrompt ?? last(all, 'lastPrompt'), cwd };
}

const cache = new Map<string, { mtimeMs: number; size: number; label: SessionLabel }>();

export function readLabelCached(file: string, mtimeMs: number, size: number): SessionLabel {
  const hit = cache.get(file);
  if (hit && hit.mtimeMs === mtimeMs && hit.size === size) {
    return hit.label;
  }
  const label = readLabel(file);
  cache.set(file, { mtimeMs, size, label });
  return label;
}
