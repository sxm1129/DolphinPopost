/**
 * Focused regression tests for Round 2 SSRF / redirect / symlink / response-cancel fixes:
 * - SKL-P1-03: IPv6 transition/reserved/multicast, zone-ID strip, *.localhost, non-standard IPv4, IPv4 >= 224
 * - SKL-P1-01: collect.ts plain-HTTP fix, bounded manual redirects, symlink/realpath guards, bad % URI
 * - SKL-P1-02: paid-download.ts & sfx/cache.ts bounded manual redirects, downgrade/loopback/private blocks, body cancel
 * - SKL-P2-06: api.ts readCapped cancels body before throwing TooLarge on oversized content-length
 */
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { sha256 } from '../../src/core/util';
import { isTooLarge, readCapped } from '../../src/providers/api';
import { isLoopbackHost, isPrivateOrMetadataHost } from '../../src/providers/base';
import { createDiskRuntime } from '../../src/testing/disk';
import { createTestRuntime } from '../../src/testing/memory';
import { downloadPaid } from '../../src/video/paid-download';
import { cachedSound, SfxUnavailable } from '../../src/video/sfx/cache';
import type { SfxSound } from '../../src/video/sfx/catalogue';
import { collectSource } from '../../src/video/source/collect';
import { tinyPng } from '../image-helpers';

const trackableResponse = (status: number, headers: Record<string, string> = {}, onCancel?: () => void) => {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
    },
    cancel() {
      cancelled = true;
      onCancel?.();
    },
  });
  return { response: new Response(body, { status, headers }), wasCancelled: () => cancelled };
};

const makeSound = (id: string, url: string, bytes: Uint8Array): SfxSound => ({
  id,
  cues: ['pop'],
  category: 'pop',
  name: id,
  description: 'test sound',
  url,
  sha256: sha256(bytes),
  bytes: bytes.length,
  seconds: 0.2,
  channels: 2,
  sync: 0.05,
  meets: 'hit',
  peak: 0.05,
  loudness: { lufs: -22, truePeakDb: -6, tier: 'medium' },
  underVoiceDb: -2,
  fitsSeconds: [0.1, 0.4],
  licence: 'CC0-1.0',
});

describe('SKL-P1-03: base.ts host classification', () => {
  it('blocks IPv6 transition/reserved/multicast, zone IDs, *.localhost, non-standard IPv4, and IPv4 >= 224', () => {
    for (const host of [
      'localhost',
      'sub.localhost',
      'a.b.localhost.',
      'metadata.google.internal',
      'metadata.goog',
      '0.0.0.0',
      '10.0.0.1',
      '100.64.0.1',
      '127.0.0.1',
      '169.254.169.254',
      '172.16.0.1',
      '192.168.1.1',
      '224.0.0.1',
      '239.255.255.250',
      '240.0.0.1',
      '255.255.255.255',
      '2130706433',
      '0x7f000001',
      '0177.0.0.1',
      '127.1',
      '0x7f.0.0.1',
      '::',
      '::1',
      '[::1]',
      'fe80::1%eth0',
      '[fe80::1%25eth0]',
      'fc00::1',
      'fd12:3456::1',
      'ff02::1',
      '[64:ff9b::127.0.0.1]',
      '[64:ff9b::a9fe:a9fe]',
      '[64:ff9b:1::127.0.0.1]',
      '[::ffff:0:127.0.0.1]',
      '[::ffff:0:93.184.216.34]',
      '[::ffff:127.0.0.1]',
      '[::ffff:224.0.0.1]',
      '[::127.0.0.1]',
      '[2002:7f00:0001::]',
      '[2001:0000::1]',
      '[2001::1]',
      '[100::1]',
    ]) {
      expect(isPrivateOrMetadataHost(host), `private: ${host}`).toBe(true);
    }
    for (const host of ['93.184.216.34', '172.32.0.1', '223.255.255.255', '1572395042', '::93.184.216.34', '2001:4860:4860::8888', 'cdn.example']) {
      expect(isPrivateOrMetadataHost(host), `public: ${host}`).toBe(false);
    }
  });

  it('matches *.localhost strictly in isLoopbackHost and rejects non-canonical loopback/zone-ID tricks', () => {
    for (const host of ['localhost', 'sub.localhost', 'a.b.localhost.', '127.0.0.1', '127.255.255.254', '::1', '[::1]']) {
      expect(isLoopbackHost(host), `loopback: ${host}`).toBe(true);
    }
    for (const host of ['.localhost', '..localhost', 'a..localhost', '0177.0.0.1', '0x7f000001', '127.1', '::1%lo0', '224.0.0.1', '169.254.169.254', 'cdn.example']) {
      expect(isLoopbackHost(host), `not loopback: ${host}`).toBe(false);
    }
  });
});

describe('SKL-P1-01: source/collect.ts SSRF, redirects, symlinks, and URI decoding', () => {
  it('blocks plain HTTP metadata/private sources and allows loopback HTTP sources', async () => {
    const seen: string[] = [];
    const rt = createTestRuntime({
      fetchHandler: (req) => {
        seen.push(`${req.url} ${req.redirect}`);
        return new Response('# Local\nHello', { status: 200, headers: { 'content-type': 'text/markdown' } });
      },
    });
    for (const bad of [
      'http://169.254.169.254/latest/meta-data/',
      'http://10.0.0.1/secret',
      'http://192.168.1.1/admin',
      'http://224.0.0.1/',
      'https://169.254.169.254/latest/meta-data/',
      'https://[64:ff9b::127.0.0.1]/',
      'https://[2002:7f00:0001::]/',
      'https://[2001::1]/',
      'https://metadata.google.internal/',
      'https://service.internal/',
    ]) {
      await expect(collectSource(rt, { source: bad, outDir: '/work/out' }), bad).rejects.toThrow(/https|private|metadata/i);
    }
    expect(seen).toEqual([]);

    const ok = await collectSource(rt, { source: 'http://127.0.0.1:8080/README.md', outDir: '/work/out' });
    expect(ok.title).toBe('Local');
    expect(seen).toEqual(['http://127.0.0.1:8080/README.md manual']);
  });

  it('uses bounded manual redirects, blocks SSRF/downgrade targets, and cancels redirect/error bodies', async () => {
    const cancelled: string[] = [];
    const seen: string[] = [];
    const rt = createTestRuntime({
      fetchHandler: (req) => {
        seen.push(`${req.url} ${req.redirect}`);
        const redir = (loc: string) => trackableResponse(302, { location: loc }, () => cancelled.push(req.url)).response;
        if (req.url === 'https://acme.test/to-meta') return redir('https://169.254.169.254/secret');
        if (req.url === 'https://acme.test/to-nat64') return redir('https://[64:ff9b::a9fe:a9fe]/secret');
        if (req.url === 'https://acme.test/to-loopback') return redir('https://sub.localhost/secret');
        if (req.url === 'https://acme.test/to-http') return redir('http://acme.test/plain');
        if (req.url.startsWith('https://acme.test/hop-')) return redir(`/hop-${Number(req.url.split('-').pop()) + 1}`);
        if (req.url === 'https://acme.test/err') {
          return trackableResponse(500, {}, () => cancelled.push(req.url)).response;
        }
        if (req.url === 'https://acme.test/page') {
          return new Response('<img src="https://acme.test/pic-to-http.png"><img src="https://acme.test/pic-to-meta.png"><img src="http://169.254.169.254/bad.png">', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          });
        }
        if (req.url === 'https://acme.test/pic-to-http.png') return redir('http://acme.test/x.png');
        if (req.url === 'https://acme.test/pic-to-meta.png') return redir('https://[::ffff:169.254.169.254]/x.png');
        if (req.url === 'http://127.0.0.1:8080/page') {
          return new Response('<img src="http://127.0.0.1:8080/pic-cross-port.png"><img src="http://127.0.0.1:8080/pic-same-origin.png">', {
            status: 200,
            headers: { 'content-type': 'text/html' },
          });
        }
        if (req.url === 'http://127.0.0.1:8080/pic-cross-port.png') return redir('http://127.0.0.1:3721/api/config');
        if (req.url === 'http://127.0.0.1:8080/pic-same-origin.png') return redir('http://127.0.0.1:8080/real.png');
        if (req.url === 'http://127.0.0.1:8080/real.png') return new Response(tinyPng([1, 2, 3], 8), { status: 200, headers: { 'content-type': 'image/png' } });
        if (req.url === 'http://127.0.0.1:8080/to-other-port') return redir('http://127.0.0.1:3721/api/config');
        if (req.url === 'http://127.0.0.1:8080/to-localhost') return redir('http://localhost:8080/api/config');
        return new Response('unexpected', { status: 404 });
      },
    });

    await expect(collectSource(rt, { source: 'https://acme.test/to-meta', outDir: '/work/o1' })).rejects.toThrow(/private/i);
    await expect(collectSource(rt, { source: 'https://acme.test/to-nat64', outDir: '/work/o2' })).rejects.toThrow(/private/i);
    await expect(collectSource(rt, { source: 'https://acme.test/to-loopback', outDir: '/work/o3' })).rejects.toThrow(/private/i);
    await expect(collectSource(rt, { source: 'https://acme.test/to-http', outDir: '/work/o4' })).rejects.toThrow(/https/i);
    await expect(collectSource(rt, { source: 'http://127.0.0.1:8080/to-other-port', outDir: '/work/o4b' })).rejects.toThrow(/private/i);
    await expect(collectSource(rt, { source: 'http://127.0.0.1:8080/to-localhost', outDir: '/work/o4c' })).rejects.toThrow(/private/i);
    await expect(collectSource(rt, { source: 'https://acme.test/hop-0', outDir: '/work/o5' })).rejects.toThrow(/redirect/i);
    await expect(collectSource(rt, { source: 'https://acme.test/err', outDir: '/work/o6' })).rejects.toThrow(/HTTP 500/);
    expect(seen.every((s) => s.endsWith(' manual'))).toBe(true);
    expect(seen.some((s) => s.includes('169.254.169.254') || s.includes('sub.localhost') || s.includes('64:ff9b') || s.includes(':3721') || s.includes('localhost:8080'))).toBe(false);
    expect(cancelled).toContain('https://acme.test/to-meta');
    expect(cancelled).toContain('https://acme.test/err');

    const entry = await collectSource(rt, { source: 'https://acme.test/page', outDir: '/work/o7' });
    expect(entry.pictures).toEqual([]);
    expect(entry.skipped.failed).toHaveLength(3);
    expect(seen.some((s) => s.includes('169.254.169.254'))).toBe(false);

    const localEntry = await collectSource(rt, { source: 'http://127.0.0.1:8080/page', outDir: '/work/o8' });
    expect(localEntry.pictures.map((p) => p.from)).toEqual(['http://127.0.0.1:8080/pic-same-origin.png']);
    expect(localEntry.skipped.failed).toEqual([{ from: 'http://127.0.0.1:8080/pic-cross-port.png', why: 'a private address' }]);
    expect(seen.some((s) => s.includes(':3721'))).toBe(false);
  });

  it('rejects symlinks (file and parent dir) and malformed percent-encoded picture URIs', async () => {
    const rt = await createDiskRuntime();
    try {
      const srcDir = path.join(rt.dir, 'in');
      const outside = path.join(rt.dir, 'outside');
      const outDir = path.join(rt.dir, 'out');
      await mkdir(srcDir, { recursive: true });
      await mkdir(outside, { recursive: true });
      const png = tinyPng([12, 34, 56], 8);
      await writeFile(path.join(srcDir, 'ok.png'), png);
      await writeFile(path.join(outside, 'secret.png'), png);
      await symlink(path.join(outside, 'secret.png'), path.join(srcDir, 'link-out.png'));
      await symlink(path.join(srcDir, 'ok.png'), path.join(srcDir, 'link-in.png'));
      await symlink(outside, path.join(srcDir, 'dir-out'));
      await writeFile(
        path.join(srcDir, 'README.md'),
        [
          '![ok](ok.png)',
          '![link-out](link-out.png)',
          '![link-in](link-in.png)',
          '![dir-out](dir-out/secret.png)',
          '![bad-pct](bad%E0%A4%A.png)',
        ].join('\n'),
      );

      const entry = await collectSource(rt, { source: path.join(srcDir, 'README.md'), outDir });
      expect(entry.pictures.map((p) => p.from)).toEqual(['ok.png']);
      expect(entry.skipped.failed).toEqual([
        { from: 'link-out.png', why: 'symbolic links are not allowed' },
        { from: 'link-in.png', why: 'symbolic links are not allowed' },
        { from: 'dir-out/secret.png', why: 'outside the directory of the source' },
        { from: 'bad%E0%A4%A.png', why: 'invalid picture path' },
      ]);
    } finally {
      await rt.cleanup();
    }
  });
});

describe('SKL-P1-02: paid-download.ts and sfx/cache.ts manual redirects and body cancel', () => {
  it('blocks unsafe redirects and https->http downgrade without retrying in downloadPaid', async () => {
    const seen: string[] = [];
    const sleeps: number[] = [];
    const cancelled: string[] = [];
    const rt = createTestRuntime({
      sleep: async (ms) => void sleeps.push(ms),
      fetchHandler: (req) => {
        seen.push(`${req.url} ${req.redirect}`);
        const redir = (loc: string) => trackableResponse(302, { location: loc }, () => cancelled.push(req.url)).response;
        if (req.url === 'https://cdn.example/to-meta') return redir('https://169.254.169.254/secret');
        if (req.url === 'https://cdn.example/to-loopback') return redir('https://127.0.0.1:9999/secret');
        if (req.url === 'https://cdn.example/to-http') return redir('http://cdn.example/plain.mp3');
        if (req.url === 'http://127.0.0.1:8080/up') return redir('https://127.0.0.1:8443/down');
        if (req.url === 'http://127.0.0.1:8080/cross-port') return redir('http://127.0.0.1:3721/api/config');
        if (req.url === 'http://127.0.0.1:8080/same-origin') return redir('/ok.mp3');
        if (req.url === 'http://127.0.0.1:8080/ok.mp3') return new Response(new Uint8Array([4, 5, 6]), { status: 200 });
        if (req.url === 'https://127.0.0.1:8080/downgrade') return redir('http://127.0.0.1:8080/plain');
        if (req.url === 'https://cdn.example/rel') return redir('/final.mp3');
        if (req.url === 'https://cdn.example/final.mp3') return new Response(new Uint8Array([7, 8, 9]), { status: 200 });
        if (req.url.startsWith('https://cdn.example/hop-')) return redir(`/hop-${Number(req.url.split('-').pop()) + 1}`);
        return new Response('nope', { status: 404 });
      },
    });
    const opts = { what: 'the music', again: 'Try again.', maxBytes: 1024 };
    await expect(downloadPaid(rt, 'https://cdn.example/to-meta', opts)).rejects.toThrow(/private|metadata/i);
    await expect(downloadPaid(rt, 'https://cdn.example/to-loopback', opts)).rejects.toThrow(/loopback/i);
    await expect(downloadPaid(rt, 'https://cdn.example/to-http', opts)).rejects.toThrow(/https/i);
    await expect(downloadPaid(rt, 'http://127.0.0.1:8080/up', opts)).rejects.toThrow(/loopback/i);
    await expect(downloadPaid(rt, 'http://127.0.0.1:8080/cross-port', opts)).rejects.toThrow(/loopback/i);
    await expect(downloadPaid(rt, 'https://127.0.0.1:8080/downgrade', opts)).rejects.toThrow(/https to http/i);
    await expect(downloadPaid(rt, 'https://cdn.example/hop-0', opts)).rejects.toThrow(/redirect/i);
    expect(await downloadPaid(rt, 'http://127.0.0.1:8080/same-origin', opts)).toEqual(new Uint8Array([4, 5, 6]));
    expect(await downloadPaid(rt, 'https://cdn.example/rel', opts)).toEqual(new Uint8Array([7, 8, 9]));
    expect(sleeps).toEqual([]);
    expect(seen.every((s) => s.endsWith(' manual'))).toBe(true);
    expect(seen.some((s) => s.includes('169.254.169.254') || s.includes(':9999') || s.includes(':8443') || s.includes(':3721'))).toBe(false);
    expect(cancelled).toContain('https://cdn.example/to-meta');
  });

  it('blocks unsafe redirects and cancels bodies on redirects and non-2xx in sfx/cache.ts', async () => {
    const bytes = new TextEncoder().encode('RIFF-ok-sound');
    const seen: string[] = [];
    const cancelled: string[] = [];
    const rt = createTestRuntime({
      env: { HOME: '/home/u' },
      fetchHandler: (req) => {
        seen.push(`${req.url} ${req.redirect}`);
        const redir = (loc: string) => trackableResponse(302, { location: loc }, () => cancelled.push(req.url)).response;
        if (req.url === 'https://static.example/to-meta.wav') return redir('https://[64:ff9b::127.0.0.1]/s.wav');
        if (req.url === 'https://static.example/to-loopback.wav') return redir('https://sub.localhost/s.wav');
        if (req.url === 'https://static.example/to-http.wav') return redir('http://static.example/s.wav');
        if (req.url === 'https://static.example/err.wav') {
          return trackableResponse(503, {}, () => cancelled.push(req.url)).response;
        }
        if (req.url.startsWith('https://static.example/hop-')) return redir(`/hop-${Number(req.url.split('-').pop()) + 1}`);
        if (req.url === 'http://127.0.0.1:8080/cross-port.wav') return redir('http://127.0.0.1:3721/api/config');
        if (req.url === 'http://127.0.0.1:8080/to-localhost.wav') return redir('http://localhost:8080/s.wav');
        if (req.url === 'http://127.0.0.1:8080/same-origin.wav') return redir('/real-local.wav');
        if (req.url === 'http://127.0.0.1:8080/real-local.wav') return new Response(bytes, { status: 200 });
        if (req.url === 'https://static.example/rel.wav') return redir('/real.wav');
        if (req.url === 'https://static.example/real.wav') return new Response(bytes, { status: 200 });
        return new Response('missing', { status: 404 });
      },
    });

    for (const [id, url, pattern] of [
      ['m', 'https://static.example/to-meta.wav', /private|metadata/i],
      ['l', 'https://static.example/to-loopback.wav', /loopback/i],
      ['lp', 'http://127.0.0.1:8080/cross-port.wav', /loopback/i],
      ['lh', 'http://127.0.0.1:8080/to-localhost.wav', /loopback/i],
      ['h', 'https://static.example/to-http.wav', /https/i],
      ['r', 'https://static.example/hop-0', /redirect/i],
      ['e', 'https://static.example/err.wav', /HTTP 503/],
    ] as const) {
      await expect(cachedSound(rt, makeSound(id, url, bytes))).rejects.toBeInstanceOf(SfxUnavailable);
      await expect(cachedSound(rt, makeSound(id, url, bytes))).rejects.toThrow(pattern);
    }

    const okLocal = await cachedSound(rt, makeSound('ok-local', 'http://127.0.0.1:8080/same-origin.wav', bytes));
    expect(okLocal).toMatchObject({ from: 'download', bytes });
    const ok = await cachedSound(rt, makeSound('ok', 'https://static.example/rel.wav', bytes));
    expect(ok).toMatchObject({ from: 'download', bytes });
    expect(seen.every((s) => s.endsWith(' manual'))).toBe(true);
    expect(seen.some((s) => s.includes('64:ff9b') || s.includes('sub.localhost') || s.includes(':3721') || s.includes('localhost:8080'))).toBe(false);
    expect(cancelled).toContain('https://static.example/to-meta.wav');
    expect(cancelled).toContain('https://static.example/err.wav');
  });
});

describe('SKL-P2-06: api.ts readCapped cancels oversized content-length bodies', () => {
  it('calls response.body.cancel() before throwing TooLarge when content-length exceeds limit', async () => {
    const t = trackableResponse(200, { 'content-length': '2048' });
    let err: unknown;
    try {
      await readCapped(t.response, 1024);
    } catch (e) {
      err = e;
    }
    expect(isTooLarge(err)).toBe(true);
    expect(t.wasCancelled()).toBe(true);
  });
});
