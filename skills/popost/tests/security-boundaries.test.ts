import { request as httpRequest } from 'node:http';
import { mkdtemp, mkdir, writeFile, symlink, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { Project } from '../src/core/project';
import { createNodeRuntime } from '../src/node-runtime';
import { PopostClient, downloadResult } from '../src/providers/api';
import { downloadUrl } from '../src/providers/base';
import { registryGet } from '../src/update/check';
import { createTestRuntime } from '../src/testing/memory';
import { readProjectFile } from '../src/render/offline';
import { originAllowed } from '../src/editor/request-security';
import { serveProject } from '../src/editor/server';
import { sendFile } from '../src/video/preview/files';
import { cloudEditor, deviceEditor } from './cloud-helpers';
import { bodyJson, editorFixture, get, ORIGIN, post, PORT } from './editor-helpers';

describe('local editor security boundaries', () => {
  it('rejects rebound hosts on reads and writes, including a matching Origin', async () => {
    const { rt, state } = await editorFixture();
    const headers = { host: `foreign.example:${PORT}`, origin: `http://foreign.example:${PORT}` };
    for (const route of ['/api/project', '/editor.html', '/pages/p1.html'])
      expect((await get(rt, state, route, { headers })).status).toBe(403);
    expect((await post(rt, state, '/api/project', {}, headers)).status).toBe(403);
    expect(originAllowed({ host: `localhost:${PORT}`, origin: `https://localhost:${PORT}` }, PORT)).toBe(false);
    expect(originAllowed({ host: `localhost:${PORT}`, origin: `http://localhost:${PORT}` }, PORT)).toBe(true);
  });

  it('sandboxes raw HTML and SVG without restricting trusted editor scripts', async () => {
    const { rt, state } = await editorFixture();
    for (const file of ['evil.html', 'evil.svg']) {
      await rt.fs.writeFile(`${state.root}/${file}`, '<script>fetch("/api/project")</script>');
      const response = await get(rt, state, `/${file}`);
      expect(response.status).toBe(200);
      expect(response.headers['Content-Security-Policy']).toContain('sandbox;');
      expect(response.headers['Content-Security-Policy']).not.toContain('allow-scripts');
      expect(response.headers['X-Content-Type-Options']).toBe('nosniff');
    }
    expect((await get(rt, state, '/_editor/assets/app.js')).headers['Content-Security-Policy']).toBeUndefined();
  });

  it('rejects file and directory symlinks escaping the real project root', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'editor-boundary-'));
    try {
      const root = path.join(dir, 'project');
      await mkdir(root);
      await mkdir(path.join(dir, 'outside'));
      await writeFile(path.join(dir, 'outside', 'marker.txt'), 'private marker');
      await symlink(path.join(dir, 'outside', 'marker.txt'), path.join(root, 'file.txt'));
      await symlink(path.join(dir, 'outside'), path.join(root, 'dir'));
      await writeFile(path.join(root, 'safe.txt'), 'safe');
      const rt = createNodeRuntime();
      expect(await readProjectFile(rt, root, '/file.txt')).toBeNull();
      expect(await readProjectFile(rt, root, '/dir/marker.txt')).toBeNull();
      expect(new TextDecoder().decode((await readProjectFile(rt, root, '/safe.txt'))?.data)).toBe('safe');
      // A symlink to the project itself is valid, including platforms where /tmp is a symlink.
      await symlink(root, path.join(dir, 'alias'));
      expect(await readProjectFile(rt, path.join(dir, 'alias'), '/safe.txt')).not.toBeNull();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('cloud save boundaries', () => {
  it('rejects rebound hosts on every cloud route, and a rejected request does not end a waiting connection', async () => {
    const e = await deviceEditor();
    const { rt, state } = e;
    expect((await post(rt, state, '/api/cloud/start', {})).status).toBe(200);
    const headers = { host: `foreign.example:${PORT}`, origin: `http://foreign.example:${PORT}` };
    expect((await get(rt, state, '/api/cloud/status', { headers })).status).toBe(403);
    for (const route of ['/api/cloud/start', '/api/cloud/push']) expect((await post(rt, state, route, {}, headers)).status).toBe(403);
    expect(bodyJson(await get(rt, state, '/api/cloud/status')).state).toBe('waiting');
    expect(e.site.starts).toBe(1);
    state.cloud.dispose();
  });

  it('starting a connection is a write: a cross-site page cannot make the editor ask the site for a code', async () => {
    const e = await deviceEditor();
    expect((await post(e.rt, e.state, '/api/cloud/start', {}, {})).status).toBe(403);
    expect((await post(e.rt, e.state, '/api/cloud/start', {}, { origin: 'https://evil.test' })).status).toBe(403);
    expect(e.site.starts).toBe(0);
    expect(await e.rt.fs.stat(`${e.grantFile}.pending`)).toBeNull();
  });

  it('the writing cloud routes still require a same-origin Origin header', async () => {
    const { rt, state } = await cloudEditor({ env: { POPOST_API_KEY: '' } });
    for (const route of ['/api/cloud/start', '/api/cloud/push']) {
      expect((await post(rt, state, route, {}, {})).status, `${route} without Origin`).toBe(403);
      expect((await post(rt, state, route, {}, { origin: 'https://evil.test' })).status, `${route} cross-site`).toBe(403);
      expect((await post(rt, state, route, {}, { origin: ORIGIN })).status, `${route} same origin`).not.toBe(403);
    }
  });

  it('the cloud routes accept only their own method', async () => {
    const { rt, state } = await cloudEditor({ env: { POPOST_API_KEY: '' } });
    expect((await get(rt, state, '/api/cloud/start')).status).toBe(404);
    expect((await get(rt, state, '/api/cloud/push')).status).toBe(404);
    expect((await post(rt, state, '/api/cloud/status', {})).status).toBe(404);
    // the callback of the removed one-project upload login answers nothing on either method
    expect((await post(rt, state, '/api/cloud/callback', {})).status).toBe(404);
    expect((await get(rt, state, '/api/cloud/callback')).status).toBe(404);
  });

  it('rejects cross-origin POST before buffering oversized request bodies and sandboxes video preview SVG files', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'editor-preorigin-'));
    const ac = new AbortController();
    let listening = '';
    const rt = {
      ...createNodeRuntime(),
      signal: ac.signal,
      stdout: (chunk: string) => {
        try {
          const parsed = JSON.parse(chunk) as { listening?: string };
          if (parsed.listening) listening = parsed.listening;
        } catch {
          // ignore non-json lines
        }
      },
    };
    try {
      const project = await Project.create(rt, dir, 'preorigin');
      const running = serveProject(rt, project, 0, { enabled: false });
      for (let i = 0; i < 50 && !listening; i++) await new Promise((r) => setTimeout(r, 20));
      expect(listening).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const u = new URL(listening);
      const status = await new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            host: u.hostname,
            port: u.port,
            path: '/api/project',
            method: 'POST',
            headers: {
              host: u.host,
              origin: 'https://evil.example',
              'content-type': 'application/json',
              'content-length': String(300 * 1024 * 1024),
            },
            agent: false,
          },
          (res) => {
            res.resume();
            resolve(res.statusCode ?? 0);
          },
        );
        req.on('error', reject);
        req.end();
      });
      // Must return 403 (origin rejected) BEFORE readBody triggers 413 (body too large).
      expect(status).toBe(403);
      ac.abort();
      await running;

      // Video preview sendFile must isolate SVG files with sandbox CSP + nosniff.
      const svgBody = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
      const svgPath = path.join(dir, 'evil.svg');
      await writeFile(svgPath, svgBody);
      let sentStatus = 0;
      let sentHeaders: Record<string, string> = {};
      const chunks: Buffer[] = [];
      const resStream = Object.assign(new PassThrough(), {
        headersSent: false,
        writeHead(this: PassThrough & { headersSent: boolean }, code: number, headers: Record<string, string>) {
          this.headersSent = true;
          sentStatus = code;
          sentHeaders = headers;
          return this;
        },
      });
      resStream.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
      const finished = new Promise<void>((resolve, reject) => {
        resStream.once('end', resolve);
        resStream.once('close', resolve);
        resStream.once('error', reject);
      });
      await sendFile(rt, { method: 'GET', headers: {} } as never, resStream as never, svgPath);
      await finished;
      expect(sentStatus).toBe(200);
      expect(sentHeaders['content-type']).toBe('image/svg+xml');
      expect(sentHeaders['content-security-policy']).toContain('sandbox');
      expect(sentHeaders['x-content-type-options']).toBe('nosniff');
      expect(Buffer.concat(chunks).toString('utf8')).toBe(svgBody);
    } finally {
      ac.abort();
      await rm(dir, { recursive: true, force: true });
    }
  });

  it('blocks plaintext http, metadata/private hosts (incl. hex IPv6-mapped), and unsafe redirects without blocking fcdn.*', async () => {
    const seenRedirect: string[] = [];
    const rt = createTestRuntime({
      env: { POPOST_API_KEY: 'test-key' },
      fetchHandler: async (req) => {
        seenRedirect.push(`${req.method} ${req.url} ${req.redirect}`);
        if (req.url === 'https://cdn.example/redir-loopback-v4') {
          return new Response('', { status: 302, headers: { location: 'https://127.0.0.1:9999/secret' } });
        }
        if (req.url === 'https://cdn.example/redir-loopback-v6') {
          return new Response('', { status: 302, headers: { location: 'https://[::ffff:127.0.0.1]:9999/secret' } });
        }
        if (req.url === 'https://cdn.example/redir-http') {
          return new Response('', { status: 302, headers: { location: 'http://cdn.example/plain.png' } });
        }
        if (req.url === 'https://cdn.example/redir-rel') {
          return new Response('', { status: 302, headers: { location: '/final.png' } });
        }
        if (req.url.startsWith('https://cdn.example/hop-')) {
          const n = Number(req.url.split('-').pop());
          return new Response('', { status: 302, headers: { location: `/hop-${n + 1}` } });
        }
        if (req.url === 'https://cdn.example/final.png' || req.url === 'https://fcdn.popost.ai/img.png') {
          return new Response(new Uint8Array([1, 2, 3]), { status: 200, headers: { 'content-type': 'image/png' } });
        }
        return new Response(JSON.stringify({ success: true, data: { ok: true } }), { status: 200, headers: { 'content-type': 'application/json' } });
      },
    });

    await expect(downloadUrl(rt, 'http://169.254.169.254/latest/meta-data/', '/work/a.bin')).rejects.toThrow(/https/i);
    await expect(downloadUrl(rt, 'https://169.254.169.254/latest/meta-data/', '/work/a.bin')).rejects.toThrow(/not allowed/i);
    await expect(downloadUrl(rt, 'https://[::ffff:169.254.169.254]/latest/meta-data/', '/work/a.bin')).rejects.toThrow(/not allowed/i);
    await expect(downloadUrl(rt, 'https://[::ffff:a9fe:a9fe]/latest/meta-data/', '/work/a.bin')).rejects.toThrow(/not allowed/i);
    await expect(downloadUrl(rt, 'https://metadata.google.internal/computeMetadata/', '/work/a.bin')).rejects.toThrow(/not allowed/i);
    await expect(downloadUrl(rt, 'https://cdn.example/redir-loopback-v4', '/work/a.bin')).rejects.toThrow(/loopback/i);
    await expect(downloadUrl(rt, 'https://cdn.example/redir-loopback-v6', '/work/a.bin')).rejects.toThrow(/not allowed|loopback/i);
    await expect(downloadUrl(rt, 'https://cdn.example/redir-http', '/work/a.bin')).rejects.toThrow(/https/i);
    await expect(downloadUrl(rt, 'https://cdn.example/hop-0', '/work/a.bin')).rejects.toThrow(/redirect/i);
    await downloadUrl(rt, 'https://fcdn.popost.ai/img.png', '/work/fcdn.bin');
    expect(await rt.fs.readFile('/work/fcdn.bin')).toEqual(new Uint8Array([1, 2, 3]));
    await downloadUrl(rt, 'https://cdn.example/redir-rel', '/work/rel.bin');
    expect(await rt.fs.readFile('/work/rel.bin')).toEqual(new Uint8Array([1, 2, 3]));
    expect(seenRedirect.some((line) => line === 'GET https://fcdn.popost.ai/img.png manual')).toBe(true);

    await expect(downloadResult(rt, 'https://169.254.169.254/latest/meta-data/', '/work/b.bin')).rejects.toThrow(/private|metadata/i);
    await expect(downloadResult(rt, 'https://[::ffff:169.254.169.254]/latest/meta-data/', '/work/b.bin')).rejects.toThrow(/private|metadata/i);
    await expect(downloadResult(rt, 'https://cdn.example/redir-loopback-v4', '/work/b.bin')).rejects.toThrow(/loopback/i);
    await expect(downloadResult(rt, 'https://cdn.example/redir-loopback-v6', '/work/b.bin')).rejects.toThrow(/private|metadata|loopback/i);
    await expect(downloadResult(rt, 'https://cdn.example/redir-http', '/work/b.bin')).rejects.toThrow(/https/i);
    expect(await downloadResult(rt, 'https://fcdn.popost.ai/img.png', '/work/fcdn2.bin')).toEqual(new Uint8Array([1, 2, 3]));
    expect(seenRedirect.some((line) => line === 'GET https://cdn.example/redir-loopback-v4 manual')).toBe(true);

    await expect(registryGet(rt, 'https://cdn.example/redir-loopback-v6')).rejects.toThrow(/https|loopback/i);
    await expect(registryGet(rt, 'https://[::ffff:7f00:1]:8443/x')).rejects.toThrow(/https|loopback/i);

    // Ensure PopostClient.request sets redirect: 'error' in API-key mode too (not only device mode).
    const client = new PopostClient(rt);
    await client.request('GET', '/me');
    expect(seenRedirect.at(-1)).toMatch(/^GET https:\/\/popost\.ai\/api\/open\/v1\/me error$/);
  });
});
