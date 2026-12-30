/**
 * The apps that say nothing about themselves to the shells they run (no variable `install/agents.ts` could look for),
 * and the transcript each keeps of a session (layouts checked 2026-12):
 *
 * - WorkBuddy: `~/.workbuddy/projects/<the session's folder, encoded>/<session id>.jsonl`; it makes a working folder
 *   `WorkBuddy/<date and time>` for a task.
 * - Doubao Work: `~/.doubao/agent_mode/workspace/.sessions/<chat id>/agents/<agent id>/system/trajectory.jsonl`; a chat
 *   works in `~/Doubao/chats/<chat id>/work/…`. On Windows that folder is named by day, so it only tells the app.
 * - Antigravity: `~/.gemini/antigravity/brain/<session id>/.system_generated/logs/transcript.jsonl`.
 *
 * A report must never carry another session of the user's, so a session counts only when it is certain:
 *
 * 1. `--session ID` names it;
 * 2. the working folder carries its id (Doubao Work's chat id), and its transcript was written in the last hour;
 * 3. its transcript holds this very `popost feedback` call: these apps write a command down before they run it. Only
 *    files written in the last hour are looked at, and exactly one of them must hold the call with this message.
 *
 * Anything less names the app at most, never a transcript. The files are read on the user's machine only.
 */
import { msg } from '../i18n';
import type { Runtime } from '../runtime';
import type { TranscriptFormat } from './transcript';

export interface HostTranscript {
  readonly path: string;
  readonly format: TranscriptFormat;
}

export interface HostSession {
  readonly id: string;
  readonly sessionId: string;
  readonly transcript: HostTranscript;
}

interface HostApp {
  readonly id: string;
  readonly format: TranscriptFormat;
  /** Path segments below the home folder; `*` is any one name. */
  readonly transcripts: readonly string[];
  /** Which segment is the session's id. */
  readonly idAt: number;
  /** The folder it keeps transcripts in. */
  readonly keeps: RegExp;
  /** A working folder only this app makes; its first group, when there is one, is the session id. */
  readonly works?: RegExp;
}

const APPS: readonly HostApp[] = [
  {
    id: 'workbuddy',
    format: 'workbuddy-jsonl',
    transcripts: ['.workbuddy', 'projects', '*', '*.jsonl'],
    idAt: 3,
    keeps: /\/\.workbuddy\/projects\//i,
    works: /\/workbuddy\/\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}(?:\/|$)/i,
  },
  {
    id: 'doubao',
    format: 'chat-jsonl',
    transcripts: ['.doubao', 'agent_mode', 'workspace', '.sessions', '*', 'agents', '*', 'system', 'trajectory.jsonl'],
    idAt: 4,
    keeps: /\/\.doubao\/agent_mode\//i,
    works: /\/doubao\/chats\/([^/]+)(?:\/|$)/i,
  },
  {
    id: 'antigravity',
    format: 'antigravity-jsonl',
    transcripts: ['.gemini', 'antigravity', 'brain', '*', '.system_generated', 'logs', 'transcript.jsonl'],
    idAt: 3,
    keeps: /\/\.gemini\/antigravity\/brain\//i,
  },
];

const RECENT_MS = 3_600_000;
/** Newest first, per app. */
const FILES_READ = 8;
/**
 * Upper bound for `rt.fs.readFile` when scanning transcripts for this call: `Runtime.fs` currently has no bounded
 * tail/range-read method, so files larger than this are skipped before reading rather than loaded whole into memory.
 */
const FILE_MAX_BYTES = 8 * 1024 * 1024;
const TAIL_BYTES = 1024 * 1024;
/** The call is the last thing a transcript holds; a few lines may follow it. */
const TAIL_LINES = 40;

interface Candidate extends HostSession {
  readonly mtimeMs: number;
  readonly size: number;
}

const slashes = (path: string): string => path.replace(/\\/g, '/');

/** The app a file or folder belongs to, and the session id a working folder carries. */
export const hostOfPath = (path: string): { id: string; sessionId?: string } | undefined => {
  const plain = slashes(path);
  for (const { id, keeps, works } of APPS) {
    const match = works?.exec(plain);
    if (match || keeps.test(plain)) return { id, ...(match?.[1] ? { sessionId: match[1] } : {}) };
  }
  return undefined;
};

/** The format of a file in an app's transcript folder. */
export const formatOfPath = (path: string): TranscriptFormat | undefined => APPS.find((app) => app.keeps.test(slashes(path)))?.format;

/** Where an app keeps its transcripts, to tell the user where popost looked. */
export const transcriptsFolder = (id: string): string | undefined => {
  const app = APPS.find((known) => known.id === id);
  return app && `~/${app.transcripts.join('/')}`;
};

/** The name of an app that `popost install` does not know. */
export const hostLabel = (id: string): string | undefined => (id === 'doubao' ? msg('Doubao Work', '豆包工作') : undefined);

const listDir = async (rt: Runtime, dir: string): Promise<string[]> => rt.fs.readdir(dir).catch(() => []);

/** The files a pattern names; `fixed` puts a known name in place of the segment at that position. */
const expand = async (rt: Runtime, base: string, app: HostApp, fixed?: string): Promise<string[][]> => {
  let found: string[][] = [[]];
  for (const [index, segment] of app.transcripts.entries()) {
    const suffix = segment.startsWith('*') ? segment.slice(1) : undefined;
    if (suffix === undefined) found = found.map((names) => [...names, segment]);
    else if (fixed !== undefined && index === app.idAt) found = found.map((names) => [...names, fixed + suffix]);
    else {
      const next: string[][] = [];
      for (const names of found)
        for (const name of await listDir(rt, rt.path.join(base, ...names))) if (name.endsWith(suffix)) next.push([...names, name]);
      found = next;
    }
  }
  return found;
};

const candidatesOf = async (rt: Runtime, home: string, app: HostApp, sessionId?: string): Promise<Candidate[]> => {
  const found: Candidate[] = [];
  for (const names of await expand(rt, home, app, sessionId)) {
    const path = rt.path.join(home, ...names);
    const stat = await rt.fs.stat(path).catch(() => null);
    if (!stat?.isFile) continue;
    found.push({ id: app.id, sessionId: (names[app.idAt] ?? '').replace(/\.jsonl$/, ''), transcript: { path, format: app.format }, mtimeMs: stat.mtimeMs, size: stat.size });
  }
  return found.sort((a, b) => b.mtimeMs - a.mtimeMs);
};

interface TokenPart {
  readonly text: string;
  readonly expand: boolean;
}
type Token = readonly TokenPart[];

const COMMAND_KEYS = new Set(['command', 'commandline', 'cmd', 'command_line']);
const COMMAND_CONTAINER_KEYS = new Set(['tool_calls', 'toolcalls', 'function', 'arguments', 'args', 'input', 'parameters']);
const SKIP_RECORD_TYPES = new Set(['function_call_output', 'tool_result']);
const POPOST_BINS = new Set(['popost', 'popost.cmd', 'popost.exe', 'popost.js', 'popost.mjs', 'popost.cjs']);
const JS_RUNNERS = new Set(['node', 'node.exe', 'bun', 'bun.exe', 'tsx', 'tsx.cmd']);
const SHELL_BINS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'cmd', 'cmd.exe']);
const FEEDBACK_VALUE_FLAGS = new Set(['--dir', '--transcript', '--agent', '--session', '--out']);
const FEEDBACK_BOOL_FLAGS = new Set(['--no-transcript', '--other-transcript', '--no-media', '--confirm']);
const MAX_JSON_DEPTH = 8;
const MAX_JSON_PARSE_DEPTH = 3;
const MAX_SHELL_DEPTH = 2;

const baseName = (token: string): string => token.replace(/^.*[\\/]/, '').toLowerCase();

/** Exact message comparison tolerant of whitespace, quoting, and in-word apostrophe differences (e.g. shell vars). */
const normalizeMessage = (text: string): string =>
  text
    .replace(/([\p{L}\p{N}])['’]([\p{L}\p{N}])/gu, '$1$2')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();

const expandVars = (parts: Token, vars: ReadonlyMap<string, string>): string =>
  parts
    .map((part) =>
      part.expand
        ? part.text.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g, (full, braced?: string, bare?: string) => {
            const name = braced ?? bare;
            return name !== undefined && vars.has(name) ? (vars.get(name) ?? '') : full;
          })
        : part.text,
    )
    .join('');

/** Splits a token into `NAME` and value parts when it starts with an unquoted shell variable assignment. */
const parseAssignment = (token: Token): { name: string; value: Token } | undefined => {
  const first = token[0];
  if (!first?.expand) return undefined;
  const match = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(first.text);
  if (!match?.[1]) return undefined;
  const rest: TokenPart[] = match[2] ? [{ text: match[2], expand: true }, ...token.slice(1)] : token.slice(1);
  return { name: match[1], value: rest };
};

const decodeAnsiEscape = (ch: string): string => {
  if (ch === 'n') return '\n';
  if (ch === 'r') return '\r';
  if (ch === 't') return '\t';
  return ch;
};

const parseStatements = (input: string): Token[][] => {
  const statements: Token[][] = [];
  let tokens: Token[] = [];
  let parts: TokenPart[] = [];
  let inToken = false;
  const pushPart = (text: string, expand: boolean): void => {
    inToken = true;
    if (!text) return;
    const last = parts[parts.length - 1];
    if (last && last.expand === expand) parts[parts.length - 1] = { text: last.text + text, expand };
    else parts.push({ text, expand });
  };
  const flushToken = (): void => {
    if (!inToken) return;
    tokens.push(parts);
    parts = [];
    inToken = false;
  };
  const flushStatement = (): void => {
    flushToken();
    if (tokens.length === 0) return;
    statements.push(tokens);
    tokens = [];
  };
  for (let i = 0; i < input.length; ) {
    const ch = input[i]!;
    if (ch === ' ' || ch === '\t' || ch === '\r') {
      flushToken();
      i++;
      continue;
    }
    if (ch === '\n' || ch === ';') {
      flushStatement();
      i++;
      continue;
    }
    if (ch === '|' || (ch === '&' && input[i - 1] !== '>' && input[i - 1] !== '<')) {
      flushStatement();
      i += input[i + 1] === ch ? 2 : 1;
      continue;
    }
    if (ch === '#' && !inToken) {
      while (i < input.length && input[i] !== '\n') i++;
      continue;
    }
    if (ch === '$' && input[i + 1] === "'") {
      i += 2;
      inToken = true;
      while (i < input.length && input[i] !== "'") {
        if (input[i] === '\\' && i + 1 < input.length) {
          pushPart(decodeAnsiEscape(input[i + 1]!), false);
          i += 2;
        } else {
          pushPart(input[i]!, false);
          i++;
        }
      }
      if (input[i] === "'") i++;
      continue;
    }
    if (ch === "'") {
      i++;
      inToken = true;
      const start = i;
      while (i < input.length && input[i] !== "'") i++;
      pushPart(input.slice(start, i), false);
      if (input[i] === "'") i++;
      continue;
    }
    if (ch === '"') {
      i++;
      inToken = true;
      while (i < input.length && input[i] !== '"') {
        if (input[i] === '\\' && i + 1 < input.length) {
          const next = input[i + 1]!;
          if (next === '\n') {
            i += 2;
            continue;
          }
          if (next === '"' || next === '\\' || next === '$' || next === '`') {
            pushPart(next, false);
            i += 2;
            continue;
          }
        }
        pushPart(input[i]!, true);
        i++;
      }
      if (input[i] === '"') i++;
      continue;
    }
    if (ch === '\\') {
      const next = input[i + 1];
      if (next === '\n') {
        i += 2;
        continue;
      }
      // Preserve Windows path separators (drive, UNC, relative backslash paths) while keeping POSIX escapes intact.
      if (next === '\\' && inToken) {
        pushPart('\\', false);
        i += 2;
        continue;
      }
      const isWinPath = inToken && /^(?:[A-Za-z]:\\|\\\\)/.test(parts.map((p) => p.text).join(''));
      if (!isWinPath && next !== undefined && /['" \t;&|<>()$`#*?!=]/.test(next)) {
        pushPart(next, false);
        i += 2;
        continue;
      }
      pushPart('\\', false);
      i++;
      continue;
    }
    pushPart(ch, true);
    i++;
  }
  flushStatement();
  return statements;
};

/** Skips a leading `--profile <name>` / `--profile=<name>` flag before `feedback`, returning the first arg index or -1. */
const skipLeadingProfile = (words: readonly string[], cmdIndex: number): number => {
  let i = cmdIndex;
  const arg = words[i];
  if (arg === '--profile') {
    if (!words[i + 1]) return -1;
    i += 2;
  } else if (arg?.startsWith('--profile=')) {
    if (arg.length <= '--profile='.length) return -1;
    i += 1;
  }
  return words[i] === 'feedback' ? i + 1 : -1;
};

/** Returns the index of the first flag after `popost feedback`, or -1 if this statement is not a `popost feedback` call. */
const feedbackArgsIndex = (words: readonly string[]): number => {
  const head = words[0];
  if (!head) return -1;
  const bin = baseName(head);
  if (POPOST_BINS.has(bin)) return skipLeadingProfile(words, 1);
  if (bin === 'npx') {
    let i = 1;
    while (i < words.length && words[i]!.startsWith('-')) {
      const flag = words[i]!;
      i += flag === '-p' || flag === '--package' ? 2 : 1;
    }
    const pkg = words[i];
    return pkg && /^(?:@[^/]+\/)?popost(?:@[^\s]+)?$/i.test(pkg) ? skipLeadingProfile(words, i + 1) : -1;
  }
  if (JS_RUNNERS.has(bin)) {
    let i = 1;
    while (i < words.length && words[i]!.startsWith('-')) {
      const flag = words[i]!;
      if (flag === '-e' || flag === '--eval' || flag === '-p' || flag === '--print') return -1;
      i++;
    }
    const script = words[i];
    return script && /(?:^|[\\/])(?:cli\.(?:m?js|ts)|popost(?:\.(?:m?js|cjs))?)$/i.test(script) ? skipLeadingProfile(words, i + 1) : -1;
  }
  return -1;
};

const shellWrapperCommand = (words: readonly string[]): string | undefined => {
  const head = words[0];
  if (!head) return undefined;
  const bin = baseName(head);
  if (!SHELL_BINS.has(bin)) return undefined;
  const isCmd = bin === 'cmd' || bin === 'cmd.exe';
  for (let i = 1; i < words.length; i++) {
    const arg = words[i]!;
    if (isCmd) {
      if (/^\/c$/i.test(arg)) return words[i + 1];
      if (!arg.startsWith('/')) return undefined;
      continue;
    }
    if (arg === '--') return undefined;
    if (!arg.startsWith('-')) return undefined;
    if (/^-[A-Za-z]*c[A-Za-z]*$/.test(arg)) return words[i + 1];
    if (arg === '-o' || arg === '+o') i++;
  }
  return undefined;
};

const extractFeedbackMessage = (words: readonly string[], start: number): string | undefined => {
  let message: string | undefined;
  for (let i = start; i < words.length; i++) {
    const word = words[i]!;
    if (/^\d*[<>]+/.test(word)) {
      if (/[<>]$/.test(word)) i++;
      continue;
    }
    if (word === '--message') {
      if (message !== undefined || i + 1 >= words.length) return undefined;
      message = words[++i]!;
      continue;
    }
    if (word.startsWith('--message=')) {
      if (message !== undefined) return undefined;
      message = word.slice('--message='.length);
      continue;
    }
    if (FEEDBACK_VALUE_FLAGS.has(word)) {
      if (i + 1 >= words.length) return undefined;
      i++;
      continue;
    }
    if (FEEDBACK_BOOL_FLAGS.has(word) || [...FEEDBACK_VALUE_FLAGS].some((flag) => word.startsWith(`${flag}=`))) continue;
    return undefined;
  }
  return message;
};

const commandMatchesMessage = (command: string, target: string, depth = 0): boolean => {
  if (depth > MAX_SHELL_DEPTH) return false;
  const vars = new Map<string, string>();
  for (const rawTokens of parseStatements(command)) {
    let offset = 0;
    const stmtVars = new Map(vars);
    while (offset < rawTokens.length) {
      const assigned = parseAssignment(rawTokens[offset]!);
      if (!assigned) break;
      stmtVars.set(assigned.name, expandVars(assigned.value, stmtVars));
      offset++;
    }
    if (offset === rawTokens.length) {
      for (const [k, v] of stmtVars) vars.set(k, v);
      continue;
    }
    const words = rawTokens.slice(offset).map((token) => expandVars(token, stmtVars));
    if (words[0] === 'export') {
      for (const token of rawTokens.slice(offset + 1)) {
        const assigned = parseAssignment(token);
        if (assigned) vars.set(assigned.name, expandVars(assigned.value, vars));
      }
      continue;
    }
    const argStart = feedbackArgsIndex(words);
    if (argStart >= 0) {
      const message = extractFeedbackMessage(words, argStart);
      if (message !== undefined && normalizeMessage(message) === target) return true;
      continue;
    }
    const inner = shellWrapperCommand(words);
    if (inner !== undefined && commandMatchesMessage(inner, target, depth + 1)) return true;
  }
  return false;
};

const collectCommands = (value: unknown, out: string[], depth: number, parseDepth: number, inContainer: boolean): void => {
  if (depth > MAX_JSON_DEPTH || value === null || value === undefined) return;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (parseDepth < MAX_JSON_PARSE_DEPTH && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
      try {
        collectCommands(JSON.parse(trimmed), out, depth + 1, parseDepth + 1, inContainer);
        return;
      } catch {
        // Not JSON; fall through when directly inside a command container.
      }
    }
    if (inContainer && value.includes('feedback') && value.includes('message')) out.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectCommands(item, out, depth + 1, parseDepth, inContainer);
    return;
  }
  if (typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  if (record.role === 'user' || record.role === 'tool' || (typeof record.type === 'string' && SKIP_RECORD_TYPES.has(record.type))) return;
  for (const [key, entry] of Object.entries(record)) {
    const lower = key.toLowerCase();
    if (COMMAND_KEYS.has(lower)) {
      if (typeof entry === 'string' && entry.includes('feedback') && entry.includes('message')) out.push(entry);
    } else if (COMMAND_CONTAINER_KEYS.has(lower)) {
      collectCommands(entry, out, depth + 1, parseDepth, true);
    }
  }
};

const lineHoldsCall = (line: string, target: string): boolean => {
  if (!line.includes('feedback') || !line.includes('message')) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return false;
  }
  const commands: string[] = [];
  collectCommands(parsed, commands, 0, 0, false);
  return commands.some((cmd) => commandMatchesMessage(cmd, target));
};

const tailSlice = (data: Uint8Array, maxBytes: number): Uint8Array => {
  if (data.length <= maxBytes) return data;
  const start = data.length - maxBytes;
  const newline = data.indexOf(0x0a, start);
  return newline < 0 ? new Uint8Array() : data.subarray(newline + 1);
};

/** Whether the end of a transcript holds this call: `popost feedback` with this exact message. */
const holdsThisCall = async (rt: Runtime, candidate: Candidate, target: string): Promise<boolean> => {
  if (!target || candidate.size < 0 || candidate.size > FILE_MAX_BYTES) return false;
  const data = await rt.fs.readFile(candidate.transcript.path).catch(() => new Uint8Array());
  if (data.length > FILE_MAX_BYTES) return false;
  const text = new TextDecoder('utf-8', { fatal: false }).decode(tailSlice(data, TAIL_BYTES));
  return text
    .trimEnd()
    .split('\n')
    .slice(-TAIL_LINES)
    .some((line) => lineHoldsCall(line, target));
};

export interface HostQuery {
  /** The report's message as it was given. */
  readonly message: string;
  /** Folders to tell the app by: the working folder, the project. */
  readonly folders: readonly string[];
  /** Only this app (`--agent`). */
  readonly app?: string;
  /** `--session`. */
  readonly session?: string;
}

const strip = ({ id, sessionId, transcript }: Candidate): HostSession => ({ id, sessionId, transcript });

const namedSession = async (rt: Runtime, home: string, apps: readonly HostApp[], sessionId: string, since = 0): Promise<HostSession | undefined> => {
  for (const app of apps) {
    const [newest] = await candidatesOf(rt, home, app, sessionId);
    if (newest && newest.mtimeMs >= since) return strip(newest);
  }
  return undefined;
};

/** The one session this command certainly runs in; undefined when none, or more than one, can be told. */
export const findHostSession = async (rt: Runtime, query: HostQuery): Promise<HostSession | undefined> => {
  const home = rt.homeDir;
  if (!home) return undefined;
  const apps = APPS.filter((app) => query.app === undefined || app.id === query.app);
  if (query.session !== undefined) return namedSession(rt, home, apps, query.session);
  const since = rt.now().getTime() - RECENT_MS;
  for (const folder of query.folders) {
    const host = hostOfPath(folder);
    const app = apps.find((known) => known.id === host?.id);
    const session = app && host?.sessionId ? await namedSession(rt, home, [app], host.sessionId, since) : undefined;
    if (session) return session;
  }
  const target = normalizeMessage(query.message);
  if (!target) return undefined;
  const holding: Candidate[] = [];
  for (const app of apps) {
    const recent = (await candidatesOf(rt, home, app)).filter((c) => c.mtimeMs >= since && c.size >= 0 && c.size <= FILE_MAX_BYTES);
    for (const candidate of recent.slice(0, FILES_READ)) {
      if (await holdsThisCall(rt, candidate, target)) holding.push(candidate);
      if (holding.length > 1) return undefined;
    }
  }
  const [only] = holding;
  return only && holding.length === 1 ? strip(only) : undefined;
};
