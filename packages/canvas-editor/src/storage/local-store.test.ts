import { describe, expect, it, vi } from 'vitest';
import { ConflictError } from '../contracts';
import { HttpError, createLocalStore } from './local-store';
import type { LocalStoreOptions } from './local-store';

const ORIGIN = 'http://127.0.0.1:9';
const boot = { projectId: 'proj', width: 1080, height: 1350, name: 'Brief' };

const pageHtml = (name: string): string =>
  `<!doctype html><html><head></head><body style="margin:0"><div class="slide" data-popost-page="p1" data-popost-width="1080" data-popost-height="1350" data-popost-name="${name}" style="width:1080px;height:1350px;position:relative;overflow:hidden"><p>hi</p></div></body></html>`;

const manifest = (rev = 1): { pages: Array<Record<string, unknown>> } => ({
  pages: [{ id: 'p1', name: 'One', width: 1080, height: 1350, role: 'cover', htmlPath: 'pages/p1.html', html: pageHtml('One') + `<!-- ${rev} -->` }],
});

interface Call {
  method: string;
  url: string;
  body?: unknown;
  cache?: RequestCache;
}

function server(handlers: Record<string, (call: Call) => Response | Promise<Response>>): { fetch: typeof fetch; calls: Call[] } {
  const calls: Call[] = [];
  const impl = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const call: Call = {
      method: init?.method ?? 'GET',
      url: String(input),
      body: typeof init?.body === 'string' ? JSON.parse(init.body) : undefined,
      cache: init?.cache,
    };
    calls.push(call);
    const handler = handlers[`${call.method} ${call.url}`];
    return handler ? handler(call) : json({ ok: false, error: 'not found' }, 404);
  };
  return { fetch: impl as typeof fetch, calls };
}

const json = (data: unknown, status = 200): Response => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json' } });

function make(handlers: Parameters<typeof server>[0], extra: LocalStoreOptions = {}): { store: ReturnType<typeof createLocalStore>; calls: Call[] } {
  const s = server(handlers);
  return { store: createLocalStore(boot, { fetch: s.fetch, origin: ORIGIN, ...extra }), calls: s.calls };
}

const base: Parameters<typeof server>[0] = {
  'GET /api/project': () => json({ ok: true, manifest: manifest(), canvasRev: 'rev1' }),
  'GET /api/canvas-initial': () => json({ ok: true, manifest: manifest(0), createdAt: '2026-01-01T00:00:00Z' }),
};

describe('local store', () => {
  it('load: reads project, ensures the initial snapshot, compiles; rev = canvasRev', async () => {
    const { store, calls } = make(base);
    const doc = await store.load();
    expect(doc.rev).toBe('rev1');
    expect(doc.path).toBe('pages/proj.html');
    expect(doc.name).toBe('Brief');
    expect(doc.content).toContain('data-popost-page="p1"');
    expect(calls.map((c) => `${c.method} ${c.url}`)).toEqual(['GET /api/project', 'GET /api/canvas-initial']);
    expect(calls.every((c) => c.cache === 'no-store')).toBe(true);
  });

  it('initial: compiles canvas-initial', async () => {
    const { store } = make(base);
    const initial = await store.initial();
    expect(initial).toMatchObject({ available: true, reliable: true, source: 'local-open', createdAt: '2026-01-01T00:00:00Z' });
    expect(initial.content).toContain('data-popost-page="p1"');
  });

  it('save: splits, POSTs pages with canvasRev and force, reloads the project, returns the new rev', async () => {
    let projectRev = 'rev1';
    const { store, calls } = make({
      ...base,
      'GET /api/project': () => json({ ok: true, manifest: manifest(), canvasRev: projectRev }),
      'POST /api/project': () => {
        projectRev = 'rev2';
        return json({ ok: true, canvasRev: 'rev2', saved: [], revision: 2 });
      },
    });
    const { content } = await store.load();
    const saved = await store.save(content, { rev: 'rev1' });
    expect(saved).toEqual({ rev: 'rev2' });
    const post = calls.find((c) => c.method === 'POST')!;
    const body = post.body as { pages: Array<{ id: string; name: string; role: string; width: number }>; canvasRev: string; force: boolean };
    expect(body.canvasRev).toBe('rev1');
    expect(body.force).toBe(false);
    expect(body.pages[0]).toMatchObject({ id: 'p1', name: 'One', role: 'cover', width: 1080 });
    expect(calls.at(-1)).toMatchObject({ method: 'GET', url: '/api/project' });
    await store.save(content, { rev: 'rev2', force: true });
    expect((calls.filter((c) => c.method === 'POST').at(-1)!.body as { force: boolean }).force).toBe(true);
  });

  it('save: 409 becomes ConflictError, other failures keep status and message', async () => {
    let status = 409;
    const { store } = make({ ...base, 'POST /api/project': () => json({ ok: false, error: '工程已被修改' }, status) });
    const { content } = await store.load();
    await expect(store.save(content, { rev: 'old' })).rejects.toBeInstanceOf(ConflictError);
    await expect(store.save(content, { rev: 'old' })).rejects.toThrow('工程已被修改');
    status = 400;
    await expect(store.save(content, { rev: 'old' })).rejects.toMatchObject({ status: 400, message: '工程已被修改' });
    await expect(store.save(content, { rev: 'old' })).rejects.toBeInstanceOf(HttpError);
  });

  it('treats ok:false in a 200 reply as an error and falls back to HTTP status text', async () => {
    const { store } = make({ 'GET /api/project': () => json({ ok: false, error: 'bad' }) });
    await expect(store.load()).rejects.toThrow('bad');
    const { store: other } = make({ 'GET /api/project': () => new Response('{}', { status: 500 }) });
    await expect(other.load()).rejects.toThrow('HTTP 500');
  });

  it('preview posts content and nonce and returns the url', async () => {
    const { store, calls } = make({ 'POST /api/canvas-preview': () => json({ ok: true, url: '/_preview/u.html' }) });
    expect(await store.preview('<html></html>', 'a'.repeat(32))).toBe('/_preview/u.html');
    expect(calls[0]!.body).toEqual({ content: '<html></html>', nonce: 'a'.repeat(32) });
  });

  it('fonts: palette, install with resourceOnly and canvasRev, css texts', async () => {
    const { store, calls } = make({
      'GET /api/font-palette': () => json({ ok: true, roles: [{ id: 'inter', family: 'Inter Variable', label: 'Inter', group: 'Sans', fallback: 'sans-serif' }] }),
      'POST /api/font-install': () => json({ ok: true, installed: {}, canvasRev: 'rev9' }),
      'GET /css/inter.css': () => new Response('@font-face{}'),
      'GET /css/cjk-sans.css': () => new Response('@font-face{cjk}'),
    });
    expect((await store.fontPalette()).roles[0]!.id).toBe('inter');
    const result = await store.fontCSS(['inter', 'cjk-sans'], { rev: 'rev1' });
    expect(result).toEqual({ css: { inter: '@font-face{}', 'cjk-sans': '@font-face{cjk}' }, rev: 'rev9' });
    expect(calls.find((c) => c.url === '/api/font-install')!.body).toEqual({ roles: 'inter,cjk-sans', resourceOnly: true, canvasRev: 'rev1' });
  });

  it('save: preserves savedRev when follow-up GET /api/project fails', async () => {
    let getCount = 0;
    const { store } = make({
      ...base,
      'GET /api/project': () => {
        getCount += 1;
        return getCount === 1
          ? json({ ok: true, manifest: manifest(), canvasRev: 'rev1' })
          : new Response('<html><body>502 Bad Gateway</body></html>', { status: 502, headers: { 'Content-Type': 'text/html' } });
      },
      'POST /api/project': () => json({ ok: true, canvasRev: 'rev2' }),
    });
    const { content } = await store.load();
    await expect(store.save(content, { rev: 'rev1' })).rejects.toMatchObject({
      status: 502,
      savedRev: 'rev2',
      message: expect.stringContaining('502 Bad Gateway'),
    });
  });

  it('save: uses manifest from POST response without issuing follow-up GET', async () => {
    const postManifest = {
      pages: [{ id: 'p1', name: 'One', width: 1080, height: 1350, role: 'summary', htmlPath: 'pages/p1.html', html: pageHtml('One') }],
    };
    const { store, calls } = make({
      ...base,
      'POST /api/project': () => json({ ok: true, canvasRev: 'rev2', manifest: postManifest }),
    });
    const { content } = await store.load();
    expect(await store.save(content, { rev: 'rev1' })).toEqual({ rev: 'rev2' });
    expect(calls.filter((c) => c.method === 'GET' && c.url === '/api/project')).toHaveLength(1);
    expect(await store.save(content, { rev: 'rev2' })).toEqual({ rev: 'rev2' });
    const lastBody = calls.filter((c) => c.method === 'POST').at(-1)!.body as { pages: Array<{ role: string }> };
    expect(lastBody.pages[0]!.role).toBe('summary');
  });

  it('save: does not mix manifest from a newer revision or stale concurrent GET', async () => {
    const coverManifest = {
      pages: [{ id: 'p1', name: 'One', width: 1080, height: 1350, role: 'cover', htmlPath: 'pages/p1.html', html: pageHtml('One') }],
    };
    const newerManifest = {
      pages: [{ id: 'p1', name: 'One', width: 1080, height: 1350, role: 'other', htmlPath: 'pages/p1.html', html: pageHtml('One') }],
    };
    let getCount = 0;
    let deferNextGet = false;
    let releaseStaleGet!: (response: Response) => void;
    const { store, calls } = make({
      ...base,
      'GET /api/project': () => {
        getCount += 1;
        if (deferNextGet) {
          deferNextGet = false;
          return new Promise<Response>((resolve) => { releaseStaleGet = resolve; });
        }
        if (getCount === 1) return json({ ok: true, manifest: coverManifest, canvasRev: 'rev1' });
        if (getCount === 2) return json({ ok: true, manifest: newerManifest, canvasRev: 'rev3' });
        return json({ ok: true, manifest: newerManifest, canvasRev: 'rev4' });
      },
      'POST /api/project': () => json({ ok: true, canvasRev: 'rev2' }),
    });
    const { content } = await store.load();
    expect(await store.save(content, { rev: 'rev1' })).toEqual({ rev: 'rev2' });
    // Second save must still use coverManifest's role rather than rev3's manifest.
    await store.save(content, { rev: 'rev2' });
    const secondPost = calls.filter((c) => c.method === 'POST').at(-1)!.body as { pages: Array<{ role: string }> };
    expect(secondPost.pages[0]!.role).toBe('cover');

    // A stale GET from an earlier load must not overwrite a newer completed load.
    deferNextGet = true;
    const staleLoad = store.load();
    await store.load();
    releaseStaleGet(json({ ok: true, manifest: coverManifest, canvasRev: 'rev1' }));
    await staleLoad;
    await store.save(content, { rev: 'rev4' });
    const thirdPost = calls.filter((c) => c.method === 'POST').at(-1)!.body as { pages: Array<{ role: string }> };
    expect(thirdPost.pages[0]!.role).toBe('other');
  });

  it('fontCSS: preserves savedRev when a secondary stylesheet fetch fails', async () => {
    const { store } = make({
      'POST /api/font-install': () => json({ ok: true, installed: {}, canvasRev: 'rev9' }),
      'GET /css/inter.css': () => new Response('@font-face{}'),
      'GET /css/cjk-sans.css': () => new Response('missing', { status: 503 }),
    });
    await expect(store.fontCSS(['inter', 'cjk-sans'], { rev: 'rev1' })).rejects.toMatchObject({
      status: 503,
      savedRev: 'rev9',
      message: '字体样式无法读取',
    });

    const failing = make({
      'POST /api/font-install': () => json({ ok: true, installed: {}, canvasRev: 'rev10' }),
      'GET /css/inter.css': () => Promise.reject(new TypeError('network down')),
    });
    await expect(failing.store.fontCSS(['inter'], { rev: 'rev9' })).rejects.toMatchObject({
      savedRev: 'rev10',
      message: 'network down',
    });
  });

  it('readJsonSafe: reports HTTP status and snippet for non-JSON error bodies and non-object JSON', async () => {
    const html502 = () => new Response('<html>\n  <body>502 Bad Gateway</body>\n</html>', { status: 502, headers: { 'Content-Type': 'text/html' } });
    const cloudServer = server({
      'GET /api/project': html502,
      'POST /api/import-image': html502,
      'GET /api/cloud/status': html502,
    });
    const cloudStore = createLocalStore({ ...boot, cloud: { mode: 'anonymous' } }, { fetch: cloudServer.fetch, origin: ORIGIN });

    for (const op of [
      () => cloudStore.load(),
      () => cloudStore.uploadImage!(new File(['x'], 'a.png', { type: 'image/png' }), { rev: 'rev1' }),
      () => cloudStore.cloud!.status(),
    ]) {
      const err = await op().catch((e: unknown) => e);
      expect(err).toBeInstanceOf(HttpError);
      expect(err).not.toBeInstanceOf(SyntaxError);
      expect(err).toMatchObject({ status: 502, message: 'HTTP 502: <html> <body>502 Bad Gateway</body> </html>' });
    }

    const empty504 = make({ 'GET /api/project': () => new Response('', { status: 504 }) });
    await expect(empty504.store.load()).rejects.toMatchObject({ status: 504, message: 'HTTP 504' });

    const nonJson409 = make({
      ...base,
      'POST /api/project': () => new Response('plain conflict', { status: 409 }),
    });
    const doc = await nonJson409.store.load();
    await expect(nonJson409.store.save(doc.content, { rev: 'rev1' })).rejects.toBeInstanceOf(ConflictError);

    const nullJson = make({ 'GET /api/project': () => new Response('null', { status: 200 }) });
    await expect(nullJson.store.load()).rejects.toMatchObject({ status: 200, message: expect.stringContaining('unexpected JSON') });

    const export502 = make({
      ...base,
      'POST /api/project': () => json({ ok: true, canvasRev: 'rev5' }),
      'GET /api/export?page=all': html502,
    });
    const exportDoc = await export502.store.load();
    await expect(export502.store.downloadAll(exportDoc.content, { rev: 'rev1' })).rejects.toMatchObject({
      status: 502,
      savedRev: 'rev5',
      message: expect.stringContaining('502 Bad Gateway'),
    });
  });

  it('downloadAll: non-forced save, then export zip saved as popost-images.zip; 409 surfaces ConflictError', async () => {
    const created: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((b) => {
      created.push(b as Blob);
      return 'blob:zip';
    });
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => {});
    const names: string[] = [];
    const click = vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (this: HTMLAnchorElement) {
      names.push(this.download);
    });
    const { store, calls } = make({
      ...base,
      'POST /api/project': () => json({ ok: true, canvasRev: 'rev5' }),
      'GET /api/export?page=all': () => new Response('ZIPDATA', { headers: { 'Content-Type': 'application/zip' } }),
    });
    const { content } = await store.load();
    expect(await store.downloadAll(content, { rev: 'rev1' })).toEqual({ rev: 'rev5' });
    const order = calls.map((c) => `${c.method} ${c.url}`);
    expect(order.indexOf('POST /api/project')).toBeLessThan(order.indexOf('GET /api/export?page=all'));
    expect((calls.find((c) => c.method === 'POST')!.body as { force: boolean }).force).toBe(false);
    expect(names).toEqual(['popost-images.zip']);
    expect(await created[0]!.text()).toBe('ZIPDATA');
    click.mockRestore();

    const conflicted = make({
      ...base,
      'POST /api/project': () => json({ ok: false, error: '工程已被修改' }, 409),
      'GET /api/export?page=all': () => new Response('ZIPDATA', { headers: { 'Content-Type': 'application/zip' } }),
    });
    const doc = await conflicted.store.load();
    await expect(conflicted.store.downloadAll(doc.content, { rev: 'rev1' })).rejects.toBeInstanceOf(ConflictError);
    expect(conflicted.calls.some((c) => c.url === '/api/export?page=all')).toBe(false);
  });

  it('downloadAll surfaces the server error of the export', async () => {
    const { store } = make({
      ...base,
      'POST /api/project': () => json({ ok: true, canvasRev: 'r' }),
      'GET /api/export?page=all': () => json({ error: 'render failed' }, 500),
    });
    const { content } = await store.load();
    await expect(store.downloadAll(content, { rev: 'rev1' })).rejects.toThrow('render failed');
  });
});

describe('local store cloud adapter', () => {
  const status = (extra: Record<string, unknown> = {}) => ({ ok: true, mode: 'anonymous', state: 'idle', dirty: true, ...extra });

  it('has none unless the boot object offers cloud save', () => {
    expect(createLocalStore(boot, { origin: ORIGIN }).cloud).toBeUndefined();
    expect(createLocalStore({ ...boot, cloud: { mode: 'keyed' } }, { origin: ORIGIN }).cloud?.mode).toBe('keyed');
  });

  it('status, start and push call the local routes with the documented bodies', async () => {
    const s = server({
      'GET /api/cloud/status': () => json(status()),
      'POST /api/cloud/start': () => json({ ok: true, connected: false, authorizeUrl: 'https://popost.ai/workspace/device?code=BBBB-2222', userCode: 'BBBB-2222', expiresAt: '2026-11-14T12:10:00Z' }),
      'POST /api/cloud/push': () => json(status({ state: 'saved', dirty: false })),
    });
    const cloud = createLocalStore({ ...boot, cloud: { mode: 'anonymous' } }, { fetch: s.fetch, origin: ORIGIN }).cloud!;
    expect(await cloud.status()).toMatchObject({ state: 'idle', dirty: true });
    expect(await cloud.start('zh')).toEqual({ connected: false, authorizeUrl: 'https://popost.ai/workspace/device?code=BBBB-2222', userCode: 'BBBB-2222', expiresAt: '2026-11-14T12:10:00Z' });
    expect(await cloud.push({ force: true, lang: 'en' })).toMatchObject({ state: 'saved' });
    await cloud.push();
    expect(s.calls.map((c) => [c.method, c.url, c.body])).toEqual([
      ['GET', '/api/cloud/status', undefined],
      ['POST', '/api/cloud/start', { lang: 'zh' }],
      ['POST', '/api/cloud/push', { force: true, lang: 'en' }],
      ['POST', '/api/cloud/push', { force: false }],
    ]);
    expect(s.calls.every((c) => c.cache === 'no-store')).toBe(true);
  });

  it('a push that needs a login resolves with the status body instead of throwing; a refused start throws', async () => {
    const s = server({
      'POST /api/cloud/push': () => json(status({ ok: false, error: { code: 'LOGIN_REQUIRED', message: 'log in' } }), 409),
      'POST /api/cloud/start': () => json({ ok: false, error: 'a popost key is configured' }, 409),
    });
    const cloud = createLocalStore({ ...boot, cloud: { mode: 'anonymous' } }, { fetch: s.fetch, origin: ORIGIN }).cloud!;
    expect(await cloud.push()).toMatchObject({ ok: false, error: { code: 'LOGIN_REQUIRED' } });
    await expect(cloud.start('en')).rejects.toMatchObject({ status: 409, message: 'a popost key is configured' });
  });

  it('start: an approval found at once is { connected: true }; a refusal keeps the server\'s code; an answer without a code to show is refused', async () => {
    const answers: [number, Record<string, unknown>][] = [
      [200, { ok: true, connected: true }],
      [400, { ok: false, error: 'no user storage', code: 'CONNECT_UNAVAILABLE' }],
      [200, { ok: true, connected: false, authorizeUrl: 'https://popost.ai/workspace/device' }],
    ];
    const s = server({
      'POST /api/cloud/start': () => {
        const [code, body] = answers.shift()!;
        return json(body, code);
      },
    });
    const cloud = createLocalStore({ ...boot, cloud: { mode: 'anonymous' } }, { fetch: s.fetch, origin: ORIGIN }).cloud!;
    expect(await cloud.start('en')).toEqual({ connected: true });
    await expect(cloud.start('en')).rejects.toMatchObject({ status: 400, code: 'CONNECT_UNAVAILABLE', message: 'no user storage' });
    await expect(cloud.start('en')).rejects.toMatchObject({ status: 200 });
  });

  it('a paused status passes through with the page that has the switch', async () => {
    const s = server({ 'GET /api/cloud/status': () => json(status({ mode: 'paused', manageUrl: 'https://popost.ai/account/api-keys' })) });
    const cloud = createLocalStore({ ...boot, cloud: { mode: 'paused' } }, { fetch: s.fetch, origin: ORIGIN }).cloud!;
    expect(cloud.mode).toBe('paused');
    expect(await cloud.status()).toMatchObject({ mode: 'paused', manageUrl: 'https://popost.ai/account/api-keys' });
  });
});
