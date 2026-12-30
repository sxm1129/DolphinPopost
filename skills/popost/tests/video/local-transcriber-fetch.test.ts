/**
 * The downloader of `popost video transcriber prepare` (assets/video/local-transcriber/fetch.cjs), against a server
 * on this machine: a download whose connection is cut goes on from where it stopped, the file appears only when all
 * of it is there and its SHA-256 is the one asked for, and a wrong file is deleted.
 */
import { execFile } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

const SCRIPT = join(__dirname, '..', '..', 'assets', 'video', 'local-transcriber', 'fetch.cjs');
const BYTES = randomBytes(300_000);
const SHA = createHash('sha256').update(BYTES).digest('hex');

const run = (args: string[], nodeArgs: string[] = []): Promise<{ code: number; stdout: string; stderr: string }> =>
  new Promise((resolve) => execFile(process.execPath, [...nodeArgs, SCRIPT, ...args], { timeout: 15_000 }, (error, stdout, stderr) => resolve({ code: error ? Number(error.code ?? 1) : 0, stdout, stderr })));

describe('the model downloader', () => {
  let server: Server, dir: string, base: string;
  const ranges: (string | undefined)[] = [];
  let cut = 0;
  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'popost-fetch-'));
    server = createServer((request, response) => {
      const range = request.headers.range;
      ranges.push(range);
      const from = range ? Number(/bytes=(\d+)-/.exec(range)?.[1] ?? 0) : 0;
      response.writeHead(range ? 206 : 200, { 'content-length': BYTES.length - from, ...(range ? { 'content-range': 'bytes ' + from + '-' + (BYTES.length - 1) + '/' + BYTES.length } : {}) });
      if (cut > 0) {
        // The connection is cut after a third of the file.
        cut -= 1;
        response.write(BYTES.subarray(from, from + 100_000), () => response.destroy());
        return;
      }
      response.end(BYTES.subarray(from));
    });
    await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
    base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/model.bin';
  });
  afterAll(async () => { await new Promise((closed) => server.close(closed)); await rm(dir, { recursive: true, force: true }); });

  it('goes on from where a cut connection stopped, and leaves the checked file', async () => {
    cut = 1;
    const file = join(dir, 'a.bin');
    const r = await run([base, file, SHA, String(BYTES.length)]);
    expect([r.code, r.stderr]).toEqual([0, '']);
    expect(r.stdout).toContain('the download stopped at');
    // The second request asks for the rest, from what reached the disk (some of the 100,000 bytes sent may not have).
    expect(ranges).toHaveLength(2);
    const from = Number(/^bytes=(\d+)-$/.exec(ranges[1] ?? '')?.[1]);
    expect(from).toBeGreaterThan(0);
    expect(from).toBeLessThanOrEqual(100_000);
    expect((await readFile(file)).equals(BYTES)).toBe(true);
    expect(await stat(file + '.part').catch(() => null)).toBeNull();
  }, 60_000);

  it('deletes a file whose checksum is not the one asked for', async () => {
    const file = join(dir, 'b.bin');
    const r = await run([base, file, 'a'.repeat(64), String(BYTES.length)]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('its checksum differs');
    expect([await stat(file).catch(() => null), await stat(file + '.part').catch(() => null)]).toEqual([null, null]);
  }, 60_000);
});

describe('hardened downloader behavior', () => {
  let server: Server, dir: string, origin: string;
  let hits = 0;
  let handler: (req: IncomingMessage, res: ServerResponse) => void = (_req, res) => { res.writeHead(404); res.end(); };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'popost-fetch-hardened-'));
    server = createServer((req, res) => {
      hits += 1;
      handler(req, res);
    });
    await new Promise<void>((listening) => server.listen(0, '127.0.0.1', listening));
    origin = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  });

  beforeEach(() => { hits = 0; });
  afterAll(async () => { await new Promise((closed) => server.close(closed)); await rm(dir, { recursive: true, force: true }); });

  it('rejects oversized 200 responses (with content-length or chunked) and removes .part', async () => {
    const bigger = Buffer.concat([BYTES, randomBytes(1024)]);
    handler = (_req, res) => {
      res.writeHead(200, { 'content-length': bigger.length });
      res.end(bigger);
    };
    const file1 = join(dir, 'over-len.bin');
    const r1 = await run([origin + '/over-len', file1, SHA, String(BYTES.length)]);
    expect(r1.code).toBe(1);
    expect(r1.stderr).toContain('more than the expected ' + BYTES.length + ' bytes');
    expect(hits).toBe(1);
    expect([await stat(file1).catch(() => null), await stat(file1 + '.part').catch(() => null)]).toEqual([null, null]);

    hits = 0;
    handler = (_req, res) => {
      res.writeHead(200);
      res.write(BYTES.subarray(0, 150_000));
      res.end(Buffer.concat([BYTES.subarray(150_000), randomBytes(64)]));
    };
    const file2 = join(dir, 'over-chunked.bin');
    const r2 = await run([origin + '/over-chunked', file2, SHA, String(BYTES.length)]);
    expect(r2.code).toBe(1);
    expect(r2.stderr).toContain('more than the expected ' + BYTES.length + ' bytes');
    expect(hits).toBe(1);
    expect([await stat(file2).catch(() => null), await stat(file2 + '.part').catch(() => null)]).toEqual([null, null]);
  }, 20_000);

  it('rejects HTTP 206 responses with missing or mismatched Content-Range without appending', async () => {
    const prefix = BYTES.subarray(0, 100_000);
    const cases: { name: string; range?: string; match: string }[] = [
      { name: 'missing', match: 'without a valid Content-Range' },
      { name: 'wrong-start', range: 'bytes 0-' + (BYTES.length - 1) + '/' + BYTES.length, match: 'starting at 0, expected 100000' },
      { name: 'wrong-total', range: 'bytes 100000-' + (BYTES.length - 1) + '/' + (BYTES.length + 10), match: 'total ' + (BYTES.length + 10) },
    ];
    for (const c of cases) {
      hits = 0;
      const file = join(dir, 'bad-206-' + c.name + '.bin');
      await writeFile(file + '.part', prefix);
      handler = (_req, res) => {
        res.writeHead(206, c.range ? { 'content-range': c.range } : {});
        res.end(BYTES.subarray(100_000));
      };
      const r = await run([origin + '/bad-206', file, SHA, String(BYTES.length)]);
      expect(r.code).toBe(1);
      expect(r.stderr).toContain(c.match);
      expect(hits).toBe(1);
      expect((await readFile(file + '.part')).equals(prefix)).toBe(true);
      expect(await stat(file).catch(() => null)).toBeNull();
    }
  }, 20_000);

  it('accepts HTTP 206 with wildcard total when start and end fit expected bytes', async () => {
    const file = join(dir, 'wild-206.bin');
    await writeFile(file + '.part', BYTES.subarray(0, 120_000));
    handler = (req, res) => {
      const from = Number(/^bytes=(\d+)-$/.exec(req.headers.range ?? '')?.[1] ?? 0);
      res.writeHead(206, { 'content-range': 'bytes ' + from + '-' + (BYTES.length - 1) + '/*' });
      res.end(BYTES.subarray(from));
    };
    const r = await run([origin + '/wild', file, SHA, String(BYTES.length)]);
    expect([r.code, r.stderr]).toEqual([0, '']);
    expect((await readFile(file)).equals(BYTES)).toBe(true);
  }, 20_000);

  it('rejects HTTP 206 sending more bytes than its Content-Range promised', async () => {
    const file = join(dir, 'over-range.bin');
    await writeFile(file + '.part', BYTES.subarray(0, 100_000));
    handler = (_req, res) => {
      res.writeHead(206, { 'content-range': 'bytes 100000-100099/' + BYTES.length });
      res.end(BYTES.subarray(100_000, 100_200));
    };
    const r = await run([origin + '/over-range', file, SHA, String(BYTES.length)]);
    expect(r.code).toBe(1);
    expect(r.stderr).toContain('more bytes than its Content-Range promised');
    expect(hits).toBe(1);
    expect(await stat(file + '.part').catch(() => null)).toBeNull();
  }, 20_000);

  it('resets stale .part once on HTTP 416 and fails cleanly without spinning on persistent 416', async () => {
    const file1 = join(dir, '416-recover.bin');
    await writeFile(file1 + '.part', randomBytes(50_000));
    handler = (req, res) => {
      if (req.headers.range) { res.writeHead(416); res.end(); return; }
      res.writeHead(200, { 'content-length': BYTES.length });
      res.end(BYTES);
    };
    const r1 = await run([origin + '/416-recover', file1, SHA, String(BYTES.length)]);
    expect([r1.code, r1.stderr]).toEqual([0, '']);
    expect(hits).toBe(2);
    expect((await readFile(file1)).equals(BYTES)).toBe(true);

    hits = 0;
    const file2 = join(dir, '416-always-empty.bin');
    handler = (_req, res) => { res.writeHead(416); res.end(); };
    const r2 = await run([origin + '/416-always', file2, SHA, String(BYTES.length)]);
    expect(r2.code).toBe(1);
    expect(r2.stderr).toContain('416');
    expect(hits).toBe(1);

    hits = 0;
    const file3 = join(dir, '416-always-stale.bin');
    await writeFile(file3 + '.part', randomBytes(10_000));
    const r3 = await run([origin + '/416-always', file3, SHA, String(BYTES.length)]);
    expect(r3.code).toBe(1);
    expect(r3.stderr).toContain('416');
    expect(hits).toBe(2);
  }, 20_000);

  it('handles output stream open errors (EISDIR) and backpressure write errors (ENOSPC) without hanging', async () => {
    handler = (_req, res) => {
      res.writeHead(200, { 'content-length': BYTES.length });
      res.end(BYTES);
    };
    const file1 = join(dir, 'eisdir.bin');
    await mkdir(file1 + '.part');
    const r1 = await run([origin + '/eisdir', file1, SHA, String(BYTES.length)]);
    expect(r1.code).toBe(1);
    expect(r1.stderr).toMatch(/EISDIR|illegal operation/i);
    expect(r1.stderr).not.toContain('Unhandled');

    const preload = join(dir, 'enospc-preload.cjs');
    await writeFile(preload, `
      const { EventEmitter } = require('node:events');
      const fs = require('node:fs');
      fs.createWriteStream = () => {
        const s = new EventEmitter();
        s.closed = false;
        s.destroyed = false;
        s.write = () => {
          setImmediate(() => {
            s.destroyed = true;
            s.emit('error', Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' }));
            s.closed = true;
            s.emit('close');
          });
          return false;
        };
        s.end = () => { s.closed = true; s.emit('close'); };
        s.destroy = () => { s.destroyed = true; if (!s.closed) { s.closed = true; s.emit('close'); } };
        return s;
      };
    `);
    const file2 = join(dir, 'enospc.bin');
    const r2 = await run([origin + '/enospc', file2, SHA, String(BYTES.length)], ['--require', preload]);
    expect(r2.code).toBe(1);
    expect(r2.stderr).toContain('ENOSPC');
  }, 20_000);

  it('follows plain HTTP localhost redirects, enforces hop cap, and blocks HTTPS to HTTP downgrade', async () => {
    handler = (req, res) => {
      const path = req.url ?? '/';
      if (path === '/r1') { res.writeHead(302, { location: '/r2' }); res.end(); return; }
      if (path === '/r2') { res.writeHead(302, { location: '/final' }); res.end(); return; }
      if (path === '/final') { res.writeHead(200, { 'content-length': BYTES.length }); res.end(BYTES); return; }
      const hop = /^\/loop\/(\d+)$/.exec(path);
      if (hop) { res.writeHead(302, { location: '/loop/' + (Number(hop[1]) + 1) }); res.end(); return; }
      res.writeHead(404); res.end();
    };
    const file1 = join(dir, 'redirect-ok.bin');
    const r1 = await run([origin + '/r1', file1, SHA, String(BYTES.length)]);
    expect([r1.code, r1.stderr]).toEqual([0, '']);
    expect((await readFile(file1)).equals(BYTES)).toBe(true);

    hits = 0;
    const file2 = join(dir, 'redirect-cap.bin');
    const r2 = await run([origin + '/loop/0', file2, SHA, String(BYTES.length)]);
    expect(r2.code).toBe(1);
    expect(r2.stderr).toContain('too many redirects');
    expect(hits).toBe(6);

    hits = 0;
    const downgradePreload = join(dir, 'downgrade-preload.cjs');
    await writeFile(downgradePreload, `
      const target = ${JSON.stringify(origin + '/final')};
      globalThis.fetch = async (url) => {
        if (String(url).startsWith('https://')) {
          return new Response(null, { status: 302, headers: { location: target } });
        }
        throw new Error('HTTP target must not be fetched after HTTPS redirect');
      };
    `);
    const file3 = join(dir, 'downgrade.bin');
    const r3 = await run(['https://example.test/model.bin', file3, SHA, String(BYTES.length)], ['--require', downgradePreload]);
    expect(r3.code).toBe(1);
    expect(r3.stderr).toContain('refusing insecure redirect from https to http');
    expect(hits).toBe(0);
  }, 20_000);
});
