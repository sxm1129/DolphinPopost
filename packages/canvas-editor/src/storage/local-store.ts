import { ConflictError } from '../contracts';
import type { CloudAdapter, CloudStatus, DocStore, FontPalette, InitialDoc, LoadedDoc, LocalBoot } from '../contracts';
import type { ProjectImage } from '../host/project-tools';
import { LOCAL_PALETTE_URL, loadPalette } from '../fonts';
import { compileProject, splitProject } from './compile';
import type { CompileEnv, ProjectManifest } from './compile';

/** Failure of a skill-server call; `status` is the HTTP status (409 is mapped to ConflictError on save). */
export class HttpError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/** Error augmented with the revision already committed by a preceding server write. */
export type SavedRevError = Error & { savedRev: string };

function attachSavedRev(error: unknown, savedRev: string): SavedRevError {
  const err = error instanceof Error ? error : new Error(String(error));
  return Object.assign(err, { savedRev });
}

function formatBodySnippet(text: string): string {
  const compact = text.replace(/\s+/g, ' ').trim();
  if (!compact) return '';
  return compact.length > 120 ? compact.slice(0, 117) + '...' : compact;
}

function invalidJsonError(response: Response, text: string, reason: string): HttpError {
  const snippet = formatBodySnippet(text);
  const label = response.ok ? `HTTP ${response.status} (${reason})` : `HTTP ${response.status}`;
  return new HttpError(snippet ? `${label}: ${snippet}` : label, response.status);
}

/** Parse a JSON object response body safely, reporting HTTP status and a short snippet for non-JSON bodies (e.g. 502/504 HTML). */
async function readJsonSafe<T>(response: Response): Promise<T> {
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    throw invalidJsonError(response, text, 'invalid JSON');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw invalidJsonError(response, text, 'unexpected JSON');
  }
  return parsed as T;
}

export interface LocalStoreOptions {
  fetch?: typeof fetch;
  origin?: string;
}

interface ProjectReply {
  manifest: ProjectManifest;
  canvasRev: string;
}

interface SaveReply {
  canvasRev: string;
  manifest?: ProjectManifest;
}

interface InitialReply {
  manifest: ProjectManifest;
  createdAt: string;
}

interface ServerReply {
  ok?: boolean;
  error?: string;
}

export const EXPORT_ALL_URL = '/api/export?page=all';
export const IMAGES_ZIP_NAME = 'popost-images.zip';

/** Save a blob through a temporary download link; the object URL is revoked after 60 s. */
export function saveBlob(blob: Blob, name: string): void {
  const href = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = href;
  a.download = name;
  a.click();
  setTimeout(() => URL.revokeObjectURL(href), 60_000);
}

/** The cloud-sync routes of the skill server (`/api/cloud/*`). A `push` that cannot run answers 409 with a status body. */
function createCloudAdapter(mode: CloudAdapter['mode'], fetchImpl: typeof fetch): CloudAdapter {
  const call = async (url: string, body?: unknown): Promise<{ status: number; data: Record<string, unknown> }> => {
    const response = await fetchImpl(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store',
    });
    return { status: response.status, data: await readJsonSafe<Record<string, unknown>>(response) };
  };
  const failure = (reply: { status: number; data: Record<string, unknown> }): HttpError =>
    Object.assign(new HttpError(typeof reply.data.error === 'string' ? reply.data.error : `HTTP ${reply.status}`, reply.status), typeof reply.data.code === 'string' ? { code: reply.data.code } : {});
  const asStatus = (reply: { status: number; data: Record<string, unknown> }): CloudStatus => {
    if (typeof reply.data.state !== 'string') throw failure(reply);
    return reply.data as unknown as CloudStatus;
  };
  return {
    mode,
    async status() {
      return asStatus(await call('/api/cloud/status'));
    },
    async start(lang, opts = {}) {
      const reply = await call('/api/cloud/start', { lang, ...(opts.open ? { open: true } : {}) });
      if (reply.status !== 200 || reply.data.ok === false) throw failure(reply);
      if (reply.data.connected === true) return { connected: true };
      if (typeof reply.data.authorizeUrl !== 'string' || typeof reply.data.userCode !== 'string') throw failure(reply);
      return { connected: false, authorizeUrl: reply.data.authorizeUrl, userCode: reply.data.userCode, expiresAt: String(reply.data.expiresAt ?? ''), ...(typeof reply.data.opened === 'boolean' ? { opened: reply.data.opened } : {}) };
    },
    async push(opts = {}) {
      return asStatus(await call('/api/cloud/push', { force: opts.force === true, ...(opts.lang ? { lang: opts.lang } : {}) }));
    },
  };
}

/** Local-mode DocStore against the skill's HTTP API (current-contracts.md §4.2, §4.6, §4.7). */
export function createLocalStore(boot: LocalBoot, options: LocalStoreOptions = {}): DocStore {
  const fetchImpl: typeof fetch = options.fetch ?? ((input, init) => fetch(input, init));
  const origin = options.origin ?? window.location.origin;
  const path = `pages/${boot.projectId}.html`;
  let current: ProjectReply | undefined;
  let currentGen = 0;

  async function request<T>(url: string, body?: unknown): Promise<T> {
    const response = await fetchImpl(url, {
      method: body === undefined ? 'GET' : 'POST',
      headers: body === undefined ? {} : { 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      cache: 'no-store',
    });
    const data = await readJsonSafe<T & ServerReply>(response);
    if (!response.ok || data.ok === false) throw new HttpError(data.error || `HTTP ${response.status}`, response.status);
    return data;
  }

  const env: CompileEnv = {
    origin,
    async fetchStylesheet(url) {
      const response = await fetchImpl(url);
      if (!response.ok) throw new Error('样式文件无法读取：' + url.pathname);
      return response.text();
    },
  };

  async function load(): Promise<LoadedDoc> {
    const gen = ++currentGen;
    const loaded = await request<ProjectReply>('/api/project');
    await request('/api/canvas-initial');
    if (gen === currentGen) current = loaded;
    const content = await compileProject(loaded.manifest, env);
    return { content, rev: loaded.canvasRev, name: boot.name, path };
  }

  async function save(content: string, opts: { rev: string; force?: boolean }): Promise<{ rev: string }> {
    const pages = splitProject(content, { previousPages: current?.manifest.pages ?? [], defaultSize: boot });
    let result: SaveReply;
    try {
      result = await request<SaveReply>('/api/project', { pages, canvasRev: opts.rev, force: opts.force ?? false });
    } catch (error) {
      if (error instanceof HttpError && error.status === 409) throw new ConflictError(error.message);
      throw error;
    }
    const gen = ++currentGen;
    if (result.manifest) {
      current = { manifest: result.manifest, canvasRev: result.canvasRev };
      return { rev: result.canvasRev };
    }
    try {
      const latest = await request<ProjectReply>('/api/project');
      if (gen === currentGen && latest.canvasRev === result.canvasRev) current = latest;
    } catch (error) {
      throw attachSavedRev(error, result.canvasRev);
    }
    return { rev: result.canvasRev };
  }

  async function initial(): Promise<InitialDoc> {
    const data = await request<InitialReply>('/api/canvas-initial');
    return { content: await compileProject(data.manifest, env), available: true, reliable: true, source: 'local-open', createdAt: data.createdAt };
  }

  async function preview(html: string, nonce: string): Promise<string> {
    return (await request<{ url: string }>('/api/canvas-preview', { content: html, nonce })).url;
  }

  const fontPalette = (): Promise<FontPalette> => loadPalette(LOCAL_PALETTE_URL, fetchImpl);

  async function fontCSS(roleIds: string[], ctx: { rev: string }): Promise<{ css: Record<string, string>; rev: string }> {
    const installed = await request<SaveReply>('/api/font-install', { roles: roleIds.join(','), resourceOnly: true, canvasRev: ctx.rev });
    try {
      const css: Record<string, string> = {};
      for (const roleId of roleIds) {
        const response = await fetchImpl(`/css/${roleId}.css`, { cache: 'no-store' });
        if (!response.ok) throw new HttpError('字体样式无法读取', response.status);
        css[roleId] = await response.text();
      }
      return { css, rev: installed.canvasRev };
    } catch (error) {
      throw attachSavedRev(error, installed.canvasRev);
    }
  }

  async function uploadImage(file: File, ctx: { rev: string }): Promise<{ image: ProjectImage; rev: string }> {
    const response = await fetchImpl('/api/import-image', {
      method: 'POST',
      headers: { 'Content-Type': 'application/octet-stream', 'X-Popost-Canvas-Rev': ctx.rev },
      body: file,
    });
    const data = await readJsonSafe<ServerReply & { asset: { path: string }; width: number; height: number; canvasRev: string }>(response);
    if (!response.ok || data.ok === false) throw new HttpError(data.error || `HTTP ${response.status}`, response.status);
    return { image: { src: '/' + data.asset.path, name: file.name, width: data.width, height: data.height }, rev: data.canvasRev };
  }

  async function downloadAll(content: string, ctx: { rev: string }): Promise<{ rev: string }> {
    const saved = await save(content, { rev: ctx.rev });
    try {
      const response = await fetchImpl(EXPORT_ALL_URL, { cache: 'no-store' });
      if (!response.ok) {
        const data = await readJsonSafe<ServerReply>(response);
        throw new HttpError(data.error || '下载失败', response.status);
      }
      saveBlob(await response.blob(), IMAGES_ZIP_NAME);
      return { rev: saved.rev };
    } catch (error) {
      throw attachSavedRev(error, saved.rev);
    }
  }

  return { mode: 'local', load, save, initial, preview, fontPalette, fontCSS, uploadImage, downloadAll, ...(boot.cloud ? { cloud: createCloudAdapter(boot.cloud.mode, fetchImpl) } : {}) };
}
