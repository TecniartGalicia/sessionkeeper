import type { Breathe } from './breathe';
import { t } from './i18n';
import { redact, type SecretHit } from './secrets';

interface Block {
  type?: string;
  text?: string;
  name?: string;
  content?: unknown;
}

interface Entry {
  type?: string;
  timestamp?: string;
  message?: { role?: string; content?: string | Block[] };
  /** Codex envuelve cada elemento: `{type: 'response_item', payload: {type: 'message', role, content}}`. */
  payload?: {
    type?: string;
    role?: string;
    name?: string;
    content?: string | Block[];
    output?: unknown;
  };
}

const MAX_TOOL_OUTPUT = 2000;

function fenced(value: unknown): string {
  const raw = (typeof value === 'string' ? value : JSON.stringify(value ?? '')).slice(0, MAX_TOOL_OUTPUT);
  // La valla tiene que ser más larga que cualquiera de las que traiga el contenido.
  const longest = (raw.match(/`+/g) ?? []).reduce((n, run) => Math.max(n, run.length), 2);
  const fence = '`'.repeat(longest + 1);
  return [fence, raw, fence].join('\n');
}

function textOf(content: string | Block[] | undefined): string {
  if (typeof content === 'string') {
    return content;
  }
  if (!Array.isArray(content)) {
    return '';
  }
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block?.text === 'string') {
      parts.push(block.text);
    } else if (block?.type === 'tool_use' && block.name) {
      parts.push(`\`[${t('tool')}: ${block.name}]\``);
    } else if (block?.type === 'tool_result') {
      parts.push(fenced(block.content));
    }
  }
  return parts.join('\n\n');
}

/** Quién habla y qué dice, en el formato de Claude Code o en el de Codex. */
function messageOf(entry: Entry): { user: boolean; body: string } | undefined {
  if (entry.type === 'user' || entry.type === 'assistant') {
    return { user: entry.type === 'user', body: textOf(entry.message?.content) };
  }
  if (entry.type !== 'response_item' || !entry.payload) {
    return undefined;
  }
  const { payload } = entry;
  switch (payload.type) {
    case 'message':
      // `developer` y `system` son instrucciones de la herramienta, no conversación.
      return payload.role === 'user' || payload.role === 'assistant'
        ? { user: payload.role === 'user', body: textOf(payload.content) }
        : undefined;
    case 'function_call':
    case 'custom_tool_call':
      return { user: false, body: `\`[${t('tool')}: ${payload.name ?? '?'}]\`` };
    case 'function_call_output':
    case 'custom_tool_call_output':
      return { user: false, body: fenced(payload.output) };
    default:
      return undefined;
  }
}

export interface ExportOptions {
  /** Sustituir credenciales por marcas. Activado por defecto al compartir. */
  readonly redactSecrets?: boolean;
  readonly title?: string;
  /** Solo se tiene el final de la sesión: se dice al principio del documento. */
  readonly truncated?: boolean;
  readonly breathe?: Breathe;
}

export interface ExportResult {
  readonly markdown: string;
  readonly secrets: readonly SecretHit[];
  readonly messages: number;
  /** Cierto cuando la sesión era tan grande que solo se exportó su parte final. */
  readonly truncated?: boolean;
}

/**
 * Tope de la exportación. Node no puede crear cadenas de más de ~512 MB, y el mayor
 * rollout medido en el corpus real ocupa 536 MiB: sin este tope, exportarlo lanza
 * "Cannot create a string longer than…" en lugar de dar algo útil.
 */
export const MAX_EXPORT_BYTES = 64 * 1024 * 1024;

/**
 * Convierte una transcripción JSONL en Markdown legible. Tolera líneas ilegibles. Las
 * credenciales se sustituyen mensaje a mensaje: hacerlo sobre el documento entero paraba el
 * editor varios segundos con una sesión grande.
 */
export async function toMarkdown(jsonl: string, options: ExportOptions = {}): Promise<ExportResult> {
  const found = new Map<string, SecretHit>();
  const clean = (text: string): string => {
    if (options.redactSecrets === false) {
      return text;
    }
    const { text: safe, hits } = redact(text);
    for (const hit of hits) {
      found.set(hit.id, { ...hit, count: (found.get(hit.id)?.count ?? 0) + hit.count });
    }
    return safe;
  };

  const out: string[] = [`# ${clean(options.title ?? t('Session'))}`, ''];
  if (options.truncated) {
    out.push(`_${t('This session is very large: only its last part is exported.')}_`, '');
  }
  let messages = 0;

  for (const line of jsonl.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) {
      continue;
    }
    let entry: Entry;
    try {
      entry = JSON.parse(trimmed) as Entry;
    } catch {
      continue;
    }
    const message = messageOf(entry);
    const body = message?.body.trim();
    if (!message || !body) {
      continue;
    }
    messages++;
    const when = entry.timestamp ? ` · ${entry.timestamp}` : '';
    out.push(`### ${message.user ? t('You') : t('Agent')}${when}`, '', clean(body), '');
    await options.breathe?.();
  }

  return { markdown: out.join('\n'), secrets: [...found.values()], messages, truncated: options.truncated };
}
