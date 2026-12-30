/** `font list` / `font install`: the library, the local and downloaded sources, and what a project records. */
import { describe, expect, it } from 'vitest';
import { Project } from '../src/core/project';
import { sha256 } from '../src/core/util';
import { installProject } from '../src/fonts/install';
import { loadLibrary } from '../src/fonts/palette';
import { MAX_FONT_ASSET_BYTES, readFontAsset } from '../src/fonts/source';
import { createTestRuntime, mountPackageFiles, runCli, SKILL_ROOT, type FetchHandler } from '../src/testing/memory';
import { demoRole, mountLibrary, type DemoRole } from './font-helpers';
import { newProject, newRuntime } from './workflow-helpers';

const runtimeWith = async (
  roles: readonly DemoRole[],
  options: { withFiles?: boolean; env?: Record<string, string>; fetchHandler?: FetchHandler } = {},
) => {
  const base = await newRuntime();
  const rt = createTestRuntime({ fs: base.fs, env: options.env ?? {}, fetchHandler: options.fetchHandler });
  const digest = await mountLibrary(rt, roles, options.withFiles ?? true);
  return { rt, digest };
};

describe('font list', () => {
  it('prints the roles of the palette', async () => {
    const roles = [demoRole('serif-a'), demoRole('sans-b', 1)];
    const { rt } = await runtimeWith(roles);
    expect((await runCli(rt, ['font', 'list'])).code).toBe(0);
    const printed = rt.json() as { ok: boolean; roles: { id: string }[] };
    expect(printed.ok).toBe(true);
    expect(printed.roles.map((r) => r.id)).toEqual(['serif-a', 'sans-b']);
  });

  it('lists the roles of the real palette that ships with the package', async () => {
    const rt = await newRuntime();
    await mountPackageFiles(rt.fs, ['assets/fonts/palette.json']);
    expect((await runCli(rt, ['font', 'list'])).code).toBe(0);
    const roles = (rt.json() as { roles: { id: string; assetSha256: object }[] }).roles;
    expect(roles.length).toBeGreaterThanOrEqual(41);
    expect(roles.map((r) => r.id)).toContain('editorial-serif');
  });

  it('fails clearly when the library is missing', async () => {
    const rt = await newRuntime();
    expect((await runCli(rt, ['font', 'list'])).code).toBe(1);
    expect(String(rt.json().error)).toContain('font palette not found');
  });

  it('answers usage errors with exit 2', async () => {
    const { rt } = await runtimeWith([demoRole('a')]);
    expect((await runCli(rt, ['font'])).code).toBe(2);
    expect((await runCli(rt, ['font', 'remove'])).code).toBe(2);
  });
});

describe('font install from the Skill checkout', () => {
  it('copies the role into the project, links its CSS from every page and records it', async () => {
    const role = demoRole('serif-a');
    const { rt } = await runtimeWith([role]);
    const project = await newProject(rt, 'P');
    await project.addPage('p2', 'Two');
    const { code } = await runCli(rt, ['font', 'install', '--dir', 'P', '--roles', 'serif-a']);
    expect(code).toBe(0);
    const out = rt.json() as { ok: boolean; cssInjected: boolean; installed: { installed: Record<string, unknown>[]; totalBytes: number } };
    expect(out).toMatchObject({ ok: true, cssInjected: true, links: '<link rel="stylesheet" href="../css/serif-a.css">' });
    expect(out.installed.installed[0]).toMatchObject({
      id: 'serif-a',
      family: 'Family serif-a',
      cssPath: 'css/serif-a.css',
      licensePath: 'fonts/serif-a/LICENSE',
      fileCount: 2,
    });

    for (const [name, data] of Object.entries(role.files)) expect(await rt.fs.readFile(`/work/P/fonts/serif-a/${name}`)).toEqual(data);
    expect(await rt.fs.readText('/work/P/fonts/serif-a/LICENSE')).toBe(role.license);
    expect(await rt.fs.readText('/work/P/css/serif-a.css')).toContain("url('../fonts/serif-a/serif-a-0.woff2')");
    expect(await rt.fs.readText('/work/P/css/chosen.css')).toContain('/* === serif-a · Family serif-a === */');
    const fontsManifest = JSON.parse(await rt.fs.readText('/work/P/fonts-manifest.json')) as { version: string; installed_roles: { id: string }[] };
    expect(fontsManifest).toMatchObject({ version: '2.0.0', installed_roles: [{ id: 'serif-a' }] });

    const reloaded = await Project.load(rt, 'P');
    expect(reloaded.manifest.fonts.map((f) => f.id)).toEqual(['serif-a']);
    expect(reloaded.manifest.fonts[0]).toMatchObject({ cssFamily: 'Family serif-a', cssPath: 'css/serif-a.css' });
    for (const pid of ['p1', 'p2'])
      expect(await reloaded.readPageHtml(pid)).toContain('<link rel="stylesheet" href="../css/serif-a.css"></head>');
  });

  it('keeps earlier roles when another is added, and links each font once', async () => {
    const { rt } = await runtimeWith([demoRole('serif-a'), demoRole('sans-b', 1)]);
    await newProject(rt, 'P');
    await runCli(rt, ['font', 'install', '--dir', 'P', '--roles', 'serif-a']);
    await runCli(rt, ['font', 'install', '--dir', 'P', '--roles', 'sans-b,serif-a']);
    const printed = rt.json() as { installed: { totalInstalled: number } };
    expect(printed.installed.totalInstalled).toBe(2);
    const manifest = JSON.parse(await rt.fs.readText('/work/P/fonts-manifest.json')) as { installed_roles: { id: string }[] };
    expect(manifest.installed_roles.map((r) => r.id).sort()).toEqual(['sans-b', 'serif-a']);
    const html = await (await Project.load(rt, 'P')).readPageHtml('p1');
    expect(html.match(/href="\.\.\/css\/serif-a\.css"/g)).toHaveLength(1);
    expect(html).toContain('../css/sans-b.css');
    expect(await rt.fs.readText('/work/P/css/chosen.css')).toContain('sans-b');
  });

  it('rejects unknown roles before touching the project', async () => {
    const { rt } = await runtimeWith([demoRole('serif-a')]);
    await newProject(rt, 'P');
    const result = await runCli(rt, ['font', 'install', '--dir', 'P', '--roles', 'serif-a,nope']);
    expect(result.code).toBe(1);
    expect(String(rt.json().error)).toContain('unknown font roles: nope');
    expect(await rt.fs.stat('/work/P/fonts')).toBeNull();
  });

  it('does not leave fonts behind in a directory that is not a project', async () => {
    const { rt } = await runtimeWith([demoRole('serif-a')]);
    const result = await runCli(rt, ['font', 'install', '--dir', 'plain', '--roles', 'serif-a']);
    expect(result.code).toBe(1);
    expect(await rt.fs.stat('/work/plain')).toBeNull();
  });
});

describe('font install: Chinese roles in a project whose copy is not Chinese', () => {
  const WARNING = (language: string) =>
    `cjk-sans is a Chinese font role, but this project's copy language is ${language}: its stylesheet is large and the export repeats it on every page; install it only if the copy has Chinese text.`;

  const installed = async (language: string | null, roles = 'cjk-sans') => {
    const { rt } = await runtimeWith([demoRole('cjk-sans'), demoRole('cjk-serif', 1), demoRole('latin-inter', 1)]);
    await newProject(rt, 'P');
    if (language) await runCli(rt, ['settings', '--dir', 'P', '--language', language]);
    const { code } = await runCli(rt, ['font', 'install', '--dir', 'P', '--roles', roles]);
    expect(code).toBe(0);
    return { rt, out: rt.json() as { ok: boolean; installed: { installed: { id: string }[] }; warnings?: string[] } };
  };

  it('warns, but still installs, when the project language is English', async () => {
    const { rt, out } = await installed('en');
    expect(out.ok).toBe(true);
    expect(out.warnings).toEqual([WARNING('en')]);
    expect(out.installed.installed.map((role) => role.id)).toEqual(['cjk-sans']);
    expect((await Project.load(rt, 'P')).manifest.fonts.map((font) => font.id)).toEqual(['cjk-sans']);
    expect(await rt.fs.readText('/work/P/css/cjk-sans.css')).toContain('Family cjk-sans');
  });

  it('warns once per Chinese role and not for the others', async () => {
    const { out } = await installed('en-US', 'latin-inter,cjk-sans,cjk-serif');
    expect(out.warnings).toEqual([WARNING('en-US'), WARNING('en-US').replace('cjk-sans', 'cjk-serif')]);
  });

  it('says nothing for a Chinese project, an unknown language, or roles that are not Chinese', async () => {
    for (const language of ['zh', 'zh-CN', 'zh_TW', 'ZH-hans', 'en+zh', 'Chinese', '中文']) expect((await installed(language)).out.warnings, language).toBeUndefined();
    expect((await installed(null)).out.warnings).toBeUndefined();
    expect((await installed('en', 'latin-inter')).out.warnings).toBeUndefined();
  });
});

describe('font install from the public font bucket', () => {
  const serve = (roles: readonly DemoRole[], urls: string[]): FetchHandler => (request) => {
    urls.push(request.url);
    const match = /\/(?:@)?[0-9a-f]{12}\/([^/]+)\/(.+)$/.exec(request.url);
    const data = match && roles.find((r) => r.id === match[1])?.files[match[2]!];
    return data ? new Response(data.slice()) : new Response('missing', { status: 404 });
  };

  it('downloads the files the package does not ship from the public bucket version', async () => {
    const role = demoRole('serif-a');
    const urls: string[] = [];
    const { rt, digest } = await runtimeWith([role], { withFiles: false, fetchHandler: serve([role], urls) });
    await newProject(rt, 'P');
    expect((await runCli(rt, ['font', 'install', '--dir', 'P', '--roles', 'serif-a'])).code).toBe(0);
    expect(urls.sort()).toEqual(
      Object.keys(role.files).map((name) => `https://static.popost.ai/fonts/popost/${digest}/serif-a/${name}`).sort(),
    );
    for (const [name, data] of Object.entries(role.files)) expect(await rt.fs.readFile(`/work/P/fonts/serif-a/${name}`)).toEqual(data);
  });

  it('honours POPOST_FONT_BASE_URL', async () => {
    const role = demoRole('serif-a', 1);
    const urls: string[] = [];
    const { rt, digest } = await runtimeWith([role], {
      withFiles: false,
      env: { POPOST_FONT_BASE_URL: 'https://fonts.example.test/base/' },
      fetchHandler: serve([role], urls),
    });
    await newProject(rt, 'P');
    expect((await runCli(rt, ['font', 'install', '--dir', 'P', '--roles', 'serif-a'])).code).toBe(0);
    expect(urls).toEqual([`https://fonts.example.test/base/@${digest}/serif-a/serif-a-0.woff2`]);
  });

  it('refuses a file whose hash is not the palette hash, and reports a missing file', async () => {
    const role = demoRole('serif-a', 1);
    const tampered: FetchHandler = () => new Response('not the font');
    const bad = await runtimeWith([role], { withFiles: false, fetchHandler: tampered });
    await newProject(bad.rt, 'P');
    expect((await runCli(bad.rt, ['font', 'install', '--dir', 'P', '--roles', 'serif-a'])).code).toBe(1);
    expect(String(bad.rt.json().error)).toContain('does not match the library hash');

    const gone = await runtimeWith([role], { withFiles: false, fetchHandler: () => new Response('', { status: 404 }) });
    await newProject(gone.rt, 'P');
    expect((await runCli(gone.rt, ['font', 'install', '--dir', 'P', '--roles', 'serif-a'])).code).toBe(1);
    expect(String(gone.rt.json().error)).toContain('HTTP 404');
  });

  it('keeps a download cache when the host names a cache directory', async () => {
    const role = demoRole('serif-a');
    const urls: string[] = [];
    const { rt } = await runtimeWith([role], {
      withFiles: false,
      env: { POPOST_CACHE_DIR: '/cache' },
      fetchHandler: serve([role], urls),
    });
    await newProject(rt, 'P');
    await newProject(rt, 'Q');
    await runCli(rt, ['font', 'install', '--dir', 'P', '--roles', 'serif-a']);
    const first = urls.length;
    expect(first).toBe(2);
    await runCli(rt, ['font', 'install', '--dir', 'Q', '--roles', 'serif-a']);
    expect(urls.length).toBe(first);
    expect(await rt.fs.readFile('/work/Q/fonts/serif-a/serif-a-1.woff2')).toEqual(role.files['serif-a-1.woff2']);
  });

  it('rejects plain non-loopback http, private/metadata hosts, non-http schemes, and unsafe query/fragment bases', async () => {
    const role = demoRole('serif-a', 1);
    let fetches = 0;
    const fetchHandler: FetchHandler = () => {
      fetches += 1;
      return new Response('unexpected', { status: 500 });
    };
    const cases: [string, RegExp][] = [
      ['http://fonts.example.test/base', /must use https/],
      ['https://169.254.169.254/latest/meta-data', /private or metadata/],
      ['https://10.0.0.5/fonts', /private or metadata/],
      ['https://192.168.1.10/fonts', /private or metadata/],
      ['https://metadata.google.internal/fonts', /private or metadata/],
      ['https://[::ffff:169.254.169.254]/fonts', /private or metadata/],
      ['file:///etc/passwd', /unsupported font URL scheme/],
      ['https://fonts.example.test/base?token=1', /query or fragment/],
    ];
    for (const [base, pattern] of cases) {
      const { rt } = await runtimeWith([role], { withFiles: false, env: { POPOST_FONT_BASE_URL: base }, fetchHandler });
      await newProject(rt, 'P');
      expect((await runCli(rt, ['font', 'install', '--dir', 'P', '--roles', 'serif-a'])).code, base).toBe(1);
      expect(String(rt.json().error), base).toMatch(pattern);
    }
    expect(fetches).toBe(0);
  });

  it('allows explicit loopback http base URL without permitting redirect to metadata hosts', async () => {
    const role = demoRole('serif-a', 1);
    const urls: string[] = [];
    const { rt, digest } = await runtimeWith([role], {
      withFiles: false,
      env: { POPOST_FONT_BASE_URL: 'http://127.0.0.1:8787/fonts' },
      fetchHandler: serve([role], urls),
    });
    await newProject(rt, 'P');
    expect((await runCli(rt, ['font', 'install', '--dir', 'P', '--roles', 'serif-a'])).code).toBe(0);
    expect(urls).toEqual([`http://127.0.0.1:8787/fonts/@${digest}/serif-a/serif-a-0.woff2`]);

    const redirected: string[] = [];
    const bad = await runtimeWith([role], {
      withFiles: false,
      env: { POPOST_FONT_BASE_URL: 'http://127.0.0.1:8787/fonts' },
      fetchHandler: (req) => {
        redirected.push(req.url);
        return new Response(null, { status: 302, headers: { location: 'http://169.254.169.254/latest/meta-data' } });
      },
    });
    await newProject(bad.rt, 'P');
    expect((await runCli(bad.rt, ['font', 'install', '--dir', 'P', '--roles', 'serif-a'])).code).toBe(1);
    expect(String(bad.rt.json().error)).toMatch(/private or metadata/);
    expect(redirected).toHaveLength(1);
  });

  it('uses manual redirects and refuses https downgrades, metadata/loopback redirects, and >5 hops', async () => {
    const role = demoRole('serif-a', 1);
    const cases: { name: string; handler: FetchHandler; error: RegExp; maxCalls: number }[] = [
      {
        name: 'https-to-http downgrade',
        handler: (req) => {
          expect(req.redirect).toBe('manual');
          return new Response(null, { status: 302, headers: { location: 'http://cdn.example.test/font.woff2' } });
        },
        error: /must use https|https to http/,
        maxCalls: 1,
      },
      {
        name: 'redirect to metadata',
        handler: () => new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/secret' } }),
        error: /private or metadata/,
        maxCalls: 1,
      },
      {
        name: 'redirect to loopback from non-loopback',
        handler: () => new Response(null, { status: 302, headers: { location: 'https://127.0.0.1/secret' } }),
        error: /loopback/,
        maxCalls: 1,
      },
      {
        name: 'too many redirects',
        handler: (req) => {
          const hop = Number(new URL(req.url).searchParams.get('hop') ?? '0');
          return new Response(null, { status: 302, headers: { location: `https://cdn.example.test/font.woff2?hop=${hop + 1}` } });
        },
        error: /too many or invalid redirects/,
        maxCalls: 6,
      },
    ];
    for (const testCase of cases) {
      let calls = 0;
      const { rt } = await runtimeWith([role], {
        withFiles: false,
        fetchHandler: (req) => {
          calls += 1;
          return testCase.handler(req);
        },
      });
      await newProject(rt, 'P');
      expect((await runCli(rt, ['font', 'install', '--dir', 'P', '--roles', 'serif-a'])).code, testCase.name).toBe(1);
      expect(String(rt.json().error), testCase.name).toMatch(testCase.error);
      expect(calls, testCase.name).toBeLessThanOrEqual(testCase.maxCalls);
    }

    // A valid https redirect resolves cleanly.
    const seen: string[] = [];
    const ok = await runtimeWith([role], {
      withFiles: false,
      fetchHandler: (req) => {
        seen.push(req.url);
        if (seen.length === 1) {
          expect(req.redirect).toBe('manual');
          return new Response(null, { status: 302, headers: { location: 'https://cdn.example.test/serif-a-0.woff2' } });
        }
        return new Response(role.files['serif-a-0.woff2']!.slice());
      },
    });
    await newProject(ok.rt, 'P');
    expect((await runCli(ok.rt, ['font', 'install', '--dir', 'P', '--roles', 'serif-a'])).code).toBe(0);
    expect(seen).toHaveLength(2);
  });

  it('aborts hung downloads on timeout and cancels oversized streaming responses', async () => {
    const role = demoRole('serif-a', 1);
    let aborted = false;
    const hung = await runtimeWith([role], {
      withFiles: false,
      fetchHandler: (req) =>
        new Promise<Response>((_resolve, reject) => {
          req.signal.addEventListener('abort', () => {
            aborted = true;
            reject(req.signal.reason ?? new Error('aborted'));
          });
        }),
    });
    const lib = await loadLibrary(hung.rt);
    await expect(
      readFontAsset(hung.rt, lib, 'serif-a/serif-a-0.woff2', undefined, { timeoutMs: 25 }),
    ).rejects.toThrow(/cannot download font file/);
    expect(aborted).toBe(true);

    // Oversized declared Content-Length cancels body immediately.
    let declaredCancelled = false;
    const oversizedDeclared = await runtimeWith([role], {
      withFiles: false,
      fetchHandler: () =>
        new Response(
          new ReadableStream({
            start(controller) {
              controller.enqueue(new Uint8Array([1, 2, 3]));
            },
            cancel() {
              declaredCancelled = true;
            },
          }),
          { headers: { 'content-length': String(MAX_FONT_ASSET_BYTES + 1) } },
        ),
    });
    await newProject(oversizedDeclared.rt, 'P');
    expect((await runCli(oversizedDeclared.rt, ['font', 'install', '--dir', 'P', '--roles', 'serif-a'])).code).toBe(1);
    expect(String(oversizedDeclared.rt.json().error)).toContain(`exceeds ${MAX_FONT_ASSET_BYTES} byte limit`);
    expect(declaredCancelled).toBe(true);

    // Oversized chunked stream (no Content-Length) cancels reader on overflow.
    let streamCancelled = false;
    const chunk = new Uint8Array(1024 * 1024);
    let sent = 0;
    const oversizedStream = await runtimeWith([role], {
      withFiles: false,
      fetchHandler: () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              if (sent > 40) {
                controller.close();
                return;
              }
              sent += 1;
              controller.enqueue(chunk);
            },
            cancel() {
              streamCancelled = true;
            },
          }),
        ),
    });
    await newProject(oversizedStream.rt, 'P');
    expect((await runCli(oversizedStream.rt, ['font', 'install', '--dir', 'P', '--roles', 'serif-a'])).code).toBe(1);
    expect(String(oversizedStream.rt.json().error)).toContain(`exceeds ${MAX_FONT_ASSET_BYTES} byte limit`);
    expect(streamCancelled).toBe(true);
  });

  it('releases the stream reader lock on completion, over-limit truncation, and abort', async () => {
    const role = demoRole('serif-a', 1);
    const data = role.files['serif-a-0.woff2']!;
    const track = (source: UnderlyingSource<Uint8Array>) => {
      const stream = new ReadableStream<Uint8Array>(source);
      const response = new Response(stream);
      const body = response.body!;
      const origGetReader = body.getReader.bind(body);
      let released = 0;
      Object.defineProperty(body, 'getReader', {
        value: (...args: Parameters<ReadableStream<Uint8Array>['getReader']>) => {
          const reader = origGetReader(...args) as ReadableStreamDefaultReader<Uint8Array>;
          const origRelease = reader.releaseLock.bind(reader);
          reader.releaseLock = () => {
            released += 1;
            return origRelease();
          };
          return reader;
        },
      });
      return { response, stream, body, getReleased: () => released };
    };

    const ok = track({
      start(controller) {
        controller.enqueue(data.slice());
        controller.close();
      },
    });
    const okRt = await runtimeWith([role], { withFiles: false, fetchHandler: () => ok.response });
    expect(await readFontAsset(okRt.rt, await loadLibrary(okRt.rt), 'serif-a/serif-a-0.woff2')).toEqual(data);
    expect(ok.body.locked).toBe(false);
    expect(ok.stream.locked).toBe(false);
    expect(ok.getReleased()).toBe(1);

    const big = track({
      pull(controller) {
        controller.enqueue(new Uint8Array(64));
      },
    });
    const bigRt = await runtimeWith([role], { withFiles: false, fetchHandler: () => big.response });
    await expect(readFontAsset(bigRt.rt, await loadLibrary(bigRt.rt), 'serif-a/serif-a-0.woff2', undefined, { maxBytes: 128 })).rejects.toThrow(
      /exceeds 128 byte limit/,
    );
    expect(big.body.locked).toBe(false);
    expect(big.stream.locked).toBe(false);
    expect(big.getReleased()).toBe(1);

    let abortCancelled = false;
    const hung = track({
      pull() {
        return new Promise(() => undefined);
      },
      cancel() {
        abortCancelled = true;
      },
    });
    const hungRt = await runtimeWith([role], { withFiles: false, fetchHandler: () => hung.response });
    await expect(readFontAsset(hungRt.rt, await loadLibrary(hungRt.rt), 'serif-a/serif-a-0.woff2', undefined, { timeoutMs: 25 })).rejects.toThrow(
      /cannot download font file/,
    );
    expect(abortCancelled).toBe(true);
    expect(hung.body.locked).toBe(false);
    expect(hung.stream.locked).toBe(false);
    expect(hung.getReleased()).toBe(1);
  });

  it('isolates cached CSS by POPOST_FONT_BASE_URL origin and verifies cssSha256 when provided', async () => {
    const role = demoRole('serif-a', 1);
    const cssA = `@font-face { font-family: 'Family serif-a'; src: url('../serif-a/serif-a-0.woff2') format('woff2'); } /* origin-a */`;
    const cssB = `@font-face { font-family: 'Family serif-a'; src: url('../serif-a/serif-a-0.woff2') format('woff2'); } /* origin-b */`;
    const cssDefault = `@font-face { font-family: 'Family serif-a'; src: url('../serif-a/serif-a-0.woff2') format('woff2'); } /* default */`;
    const base = await newRuntime();
    const hits: string[] = [];
    const makeRt = (env: Record<string, string>) =>
      createTestRuntime({
        fs: base.fs,
        env: { POPOST_CACHE_DIR: '/cache', ...env },
        fetchHandler: (req) => {
          hits.push(req.url);
          if (req.url.includes('/css/serif-a.css')) {
            if (req.url.startsWith('https://origin-a.example.test/')) return new Response(cssA);
            if (req.url.startsWith('https://origin-b.example.test/')) return new Response(cssB);
            return new Response(cssDefault);
          }
          const match = /\/(?:@)?[0-9a-f]{12}\/([^/]+)\/(.+)$/.exec(req.url);
          const data = match && match[1] === 'serif-a' ? role.files[match[2]!] : undefined;
          return data ? new Response(data.slice()) : new Response('missing', { status: 404 });
        },
      });
    const rtA = makeRt({ POPOST_FONT_BASE_URL: 'https://origin-a.example.test/fonts' });
    await mountLibrary(rtA, [role], false);
    // Remove local CSS so it is fetched and cached from each source base.
    await rtA.fs.rm(`${SKILL_ROOT}/assets/fonts/css/serif-a.css`);
    await newProject(rtA, 'PA');
    expect((await runCli(rtA, ['font', 'install', '--dir', 'PA', '--roles', 'serif-a'])).code).toBe(0);
    expect(await rtA.fs.readText('/work/PA/css/serif-a.css')).toContain('/* origin-a */');

    const rtB = makeRt({ POPOST_FONT_BASE_URL: 'https://origin-b.example.test/fonts' });
    await newProject(rtB, 'PB');
    expect((await runCli(rtB, ['font', 'install', '--dir', 'PB', '--roles', 'serif-a'])).code).toBe(0);
    expect(await rtB.fs.readText('/work/PB/css/serif-a.css')).toContain('/* origin-b */');

    const rtDef = makeRt({});
    await newProject(rtDef, 'PD');
    expect((await runCli(rtDef, ['font', 'install', '--dir', 'PD', '--roles', 'serif-a'])).code).toBe(0);
    expect(await rtDef.fs.readText('/work/PD/css/serif-a.css')).toContain('/* default */');

    expect(hits.filter((u) => u.includes('/css/serif-a.css'))).toHaveLength(3);

    // Reinstalling from origin-a hits its own isolated cache rather than origin-b or default.
    const cssHitsBefore = hits.filter((u) => u.includes('/css/serif-a.css')).length;
    await newProject(rtA, 'PA2');
    expect((await runCli(rtA, ['font', 'install', '--dir', 'PA2', '--roles', 'serif-a'])).code).toBe(0);
    expect(await rtA.fs.readText('/work/PA2/css/serif-a.css')).toContain('/* origin-a */');
    expect(hits.filter((u) => u.includes('/css/serif-a.css'))).toHaveLength(cssHitsBefore);

    // cssSha256 mismatch is rejected when declared in palette metadata.
    const palettePath = `${SKILL_ROOT}/assets/fonts/palette.json`;
    const palette = JSON.parse(await rtA.fs.readText(palettePath)) as { roles: Record<string, unknown>[] };
    palette.roles[0]!.cssSha256 = sha256(cssDefault);
    await rtA.fs.writeFile(palettePath, JSON.stringify(palette));
    await newProject(rtA, 'PBAD');
    expect((await runCli(rtA, ['font', 'install', '--dir', 'PBAD', '--roles', 'serif-a'])).code).toBe(1);
    expect(String(rtA.json().error)).toContain('does not match the library hash');
  });

  it('preserves existing installed fonts and leaves no staging junk when reinstall fails', async () => {
    const role = demoRole('serif-a');
    let offline = false;
    let failSecond = false;
    const { rt } = await runtimeWith([role], {
      withFiles: false,
      fetchHandler: (req) => {
        if (offline) return Promise.reject(new TypeError('fetch failed'));
        if (failSecond && req.url.endsWith('serif-a-1.woff2')) return new Response('boom', { status: 503 });
        const match = /\/(?:@)?[0-9a-f]{12}\/([^/]+)\/(.+)$/.exec(req.url);
        const data = match && match[1] === 'serif-a' ? role.files[match[2]!] : undefined;
        return data ? new Response(data.slice()) : new Response('missing', { status: 404 });
      },
    });
    await newProject(rt, 'P');
    expect((await runCli(rt, ['font', 'install', '--dir', 'P', '--roles', 'serif-a'])).code).toBe(0);
    const originalCss = await rt.fs.readText('/work/P/css/serif-a.css');
    const originalChosen = await rt.fs.readText('/work/P/css/chosen.css');
    const originalManifest = await rt.fs.readText('/work/P/fonts-manifest.json');

    // Offline reinstall keeps existing files intact and creates no staging/backup entries.
    offline = true;
    expect((await runCli(rt, ['font', 'install', '--dir', 'P', '--roles', 'serif-a'])).code).toBe(1);
    for (const [name, data] of Object.entries(role.files)) {
      expect(await rt.fs.readFile(`/work/P/fonts/serif-a/${name}`)).toEqual(data);
    }
    expect(await rt.fs.readText('/work/P/fonts/serif-a/LICENSE')).toBe(role.license);
    expect(await rt.fs.readText('/work/P/css/serif-a.css')).toBe(originalCss);
    expect(await rt.fs.readText('/work/P/css/chosen.css')).toBe(originalChosen);
    expect(await rt.fs.readText('/work/P/fonts-manifest.json')).toBe(originalManifest);
    expect(await rt.fs.readdir('/work/P/fonts')).toEqual(['serif-a']);
    expect(await rt.fs.readdir('/work/P/css')).toEqual(['chosen.css', 'serif-a.css']);

    // Partial failure (second concurrent file 503) also preserves existing files and leaves no staging junk.
    offline = false;
    failSecond = true;
    expect((await runCli(rt, ['font', 'install', '--dir', 'P', '--roles', 'serif-a'])).code).toBe(1);
    for (const [name, data] of Object.entries(role.files)) {
      expect(await rt.fs.readFile(`/work/P/fonts/serif-a/${name}`)).toEqual(data);
    }
    expect(await rt.fs.readText('/work/P/css/serif-a.css')).toBe(originalCss);
    expect(await rt.fs.readdir('/work/P/fonts')).toEqual(['serif-a']);
    expect(await rt.fs.readdir('/work/P/css')).toEqual(['chosen.css', 'serif-a.css']);
  });

  it('preserves backup when css rename and rollback rename both fail, and cleans backup when rollback succeeds', async () => {
    const role = demoRole('serif-a');
    const { rt } = await runtimeWith([role]);
    await newProject(rt, 'P');
    await installProject(rt, 'serif-a', 'P');
    const originalCss = await rt.fs.readText('/work/P/css/serif-a.css');

    // Case 1: css rename fails, rollback succeeds -> original role restored, no backup/staging left behind.
    const origRename = rt.fs.rename.bind(rt.fs);
    const rollbackOkRt = {
      ...rt,
      fs: {
        ...rt.fs,
        rename: async (from: string, to: string) => {
          if (from.includes('.serif-a.css.staging-') && to.endsWith('/css/serif-a.css')) {
            throw new Error('css rename failed');
          }
          await origRename(from, to);
        },
      },
    };
    await expect(installProject(rollbackOkRt, 'serif-a', 'P')).rejects.toThrow('css rename failed');
    for (const [name, data] of Object.entries(role.files)) {
      expect(await rt.fs.readFile(`/work/P/fonts/serif-a/${name}`)).toEqual(data);
    }
    expect(await rt.fs.readText('/work/P/fonts/serif-a/LICENSE')).toBe(role.license);
    expect(await rt.fs.readText('/work/P/css/serif-a.css')).toBe(originalCss);
    expect(await rt.fs.readdir('/work/P/fonts')).toEqual(['serif-a']);
    expect(await rt.fs.readdir('/work/P/css')).toEqual(['chosen.css', 'serif-a.css']);

    // Case 2: css rename fails AND rollback rename fails -> backup directory MUST be preserved and original error rethrown.
    const rollbackFailRt = {
      ...rt,
      fs: {
        ...rt.fs,
        rename: async (from: string, to: string) => {
          if (from.includes('.serif-a.css.staging-') && to.endsWith('/css/serif-a.css')) {
            throw new Error('css rename failed');
          }
          if (from.includes('.serif-a.backup-') && to.endsWith('/fonts/serif-a')) {
            throw new Error('rollback rename failed');
          }
          await origRename(from, to);
        },
      },
    };
    await expect(installProject(rollbackFailRt, 'serif-a', 'P')).rejects.toThrow('css rename failed');
    const fontEntries = await rt.fs.readdir('/work/P/fonts');
    const backups = fontEntries.filter((name) => name.startsWith('.serif-a.backup-'));
    expect(backups).toHaveLength(1);
    expect(fontEntries.filter((name) => name.includes('.staging-'))).toEqual([]);
    for (const [name, data] of Object.entries(role.files)) {
      expect(await rt.fs.readFile(`/work/P/fonts/${backups[0]}/${name}`)).toEqual(data);
    }
    expect(await rt.fs.readText(`/work/P/fonts/${backups[0]}/LICENSE`)).toBe(role.license);
    expect(await rt.fs.readText('/work/P/css/serif-a.css')).toBe(originalCss);
    expect(await rt.fs.readdir('/work/P/css')).toEqual(['chosen.css', 'serif-a.css']);
  });
});
