/**
 * The user's words and the Agent's commands in the transcripts of the apps in hosts.ts, one line at a time, for
 * request.ts:
 *
 * - WorkBuddy: `{"type":"message","role":"user","sessionId":…,"content":[{"type":"input_text","text":…}]}`. The words sit
 *   in `<user_query>`; reminders, attached pictures' paths and, after a compaction, a summary that quotes earlier
 *   messages stand around them, and the app itself writes a message to go on after a summary.
 * - Antigravity: `{"step_index":…,"type":"USER_INPUT","content":"<USER_REQUEST>…</USER_REQUEST>…"}`.
 * - Doubao Work and other plain chat transcripts: `{"role":"user","content":"…"}`.
 */
import { isRecord } from '../providers/base';

type Line = Record<string, unknown>;

const inside = (text: string, tag: string): string =>
  [...text.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))]
    .map((match) => (match[1] ?? '').trim())
    .filter(Boolean)
    .join('\n\n');

/** Strips matched `<tag>...</tag>` blocks (supporting nested and repeatable tags) without swallowing text around unclosed tags. */
const without = (text: string, tag: string): string => {
  const tokenRe = new RegExp(`</${tag}\\s*>|<${tag}(?:\\s[^>]*)?>`, 'g');
  const openStarts: number[] = [];
  const ranges: [number, number][] = [];
  for (const match of text.matchAll(tokenRe)) {
    const token = match[0];
    const start = match.index ?? 0;
    if (token.startsWith('</')) {
      const openStart = openStarts.pop();
      if (openStart !== undefined) ranges.push([openStart, start + token.length]);
    } else {
      openStarts.push(start);
    }
  }
  if (ranges.length === 0) return text;
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  let out = '';
  let cursor = 0;
  for (const [start, end] of ranges) {
    if (start < cursor) {
      if (end > cursor) cursor = end;
      continue;
    }
    out += text.slice(cursor, start);
    cursor = end;
  }
  return out + text.slice(cursor);
};

const textOf = (content: unknown): string => {
  if (typeof content === 'string') return content;
  const parts = Array.isArray(content) ? content.filter(isRecord) : [];
  return parts.map((part) => (typeof part.text === 'string' ? part.text : '')).filter(Boolean).join('\n');
};

const SUMMARY_TAGS = ['cb_summary', 'conversation_history_summary'] as const;
const SUMMARY_OPEN = SUMMARY_TAGS.map((tag) => new RegExp(`<${tag}[\\s>]`));
const AFTER_SUMMARY = /^Please continue with the conversation based on the summarized context/;

export const workbuddyWords = (line: Line): string | undefined => {
  if (line.type !== 'message' || line.role !== 'user' || typeof line.sessionId !== 'string') return undefined;
  const raw = textOf(line.content);
  const own = SUMMARY_TAGS.reduce(without, raw);
  if (SUMMARY_OPEN.some((re) => re.test(own))) return undefined;
  const words = inside(own, 'user_query');
  if (words) return words;
  const plain = ['system-reminder', 'image_local_path'].reduce(without, own).trim();
  return own !== raw || AFTER_SUMMARY.test(plain) ? undefined : plain || undefined;
};

export const antigravityWords = (line: Line): string | undefined => {
  if (line.type !== 'USER_INPUT' || typeof line.content !== 'string') return undefined;
  return inside(line.content, 'USER_REQUEST') || ['ADDITIONAL_METADATA', 'USER_SETTINGS_CHANGE'].reduce(without, line.content).trim() || undefined;
};

export const chatWords = (line: Line): string | undefined =>
  line.type === undefined && line.role === 'user' ? textOf(line.content).trim() || undefined : undefined;

/** What the calls of an Antigravity step or a chat message were given: `tool_calls: [{args} | {function: {arguments}}]`. */
export const toolCallInputs = (line: Line): unknown[] =>
  (Array.isArray(line.tool_calls) ? line.tool_calls : []).filter(isRecord).map((call) => (isRecord(call.function) ? call.function.arguments : (call.args ?? call.arguments)));
