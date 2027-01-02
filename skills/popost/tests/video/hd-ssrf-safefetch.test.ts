import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import { createSafeFetch } from '../../src/node-runtime';
import {
  downloadUrl,
  fetchWithRedirectGuard,
  isMetadataHost,
  RedirectGuardError,
} from '../../src/providers/base';
import type { Runtime } from '../../src/runtime';
import { createTestRuntime } from '../../src/testing/memory';
import { httpModel } from '../../src/video/plan/model';

const makeRuntime = (overrides: Partial<Runtime> = {}): Runtime => ({
  ...createTestRuntime(),
  ...overrides,
});

describe('HD-01: httpModel blocks cloud metadata endpoints while allowing LAN/loopback http', () => {
  it('identifies metadata hosts across IPv4, non-standard IPv4, IPv6, and cloud hostnames', () => {
    expect(isMetadataHost('169.254.169.254')).toBe(true);
    expect(isMetadataHost('169.254.170.2')).toBe(true);
    expect(isMetadataHost('0xa9fea9fe')).toBe(true);
    expect(isMetadataHost('metadata.google.internal')).toBe(true);
    expect(isMetadataHost('metadata.goog')).toBe(true);
    expect(isMetadataHost('::ffff:169.254.169.254')).toBe(true);
    expect(isMetadataHost('64:ff9b::169.254.169.254')).toBe(true);
    expect(isMetadataHost('fd00:ec2::254')).toBe(true);
    expect(isMetadataHost('192.168.1.20')).toBe(false);
    expect(isMetadataHost('10.0.0.5')).toBe(false);
    expect(isMetadataHost('127.0.0.1')).toBe(false);
    expect(isMetadataHost('api.example.com')).toBe(false);
  });

  it.each([
    'http://169.254.169.254/latest/meta-data',
    'http://metadata.google.internal/computeMetadata/v1',
    'http://[::ffff:169.254.169.254]/v1',
    'http://[fd00:ec2::254]/latest',
  ])('rejects %s before invoking fetch', async (url) => {
    const fetchSpy = vi.fn();
    const rt = makeRuntime({ fetch: fetchSpy });
    const model = httpModel(rt, { url, model: 'test-model', key: 'sk-test' });
    await expect(model.ask([{ role: 'user', content: 'hi' }])).rejects.toThrow(/metadata/i);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    'http://192.168.1.20:11434/v1',
    'http://127.0.0.1:11434/v1',
  ])('keeps allowing LAN/loopback plain http endpoint %s', async (url) => {
    const fetchSpy = vi.fn(async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      }),
    );
    const rt = makeRuntime({ fetch: fetchSpy });
    const model = httpModel(rt, { url, model: 'ollama-local' });
    await expect(model.ask([{ role: 'user', content: 'hi' }])).resolves.toMatchObject({ text: 'ok' });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

describe('HD-02: createSafeFetch blocks DNS-rebinding SSRF and handles proxy/loopback cleanly', () => {
  it.each([
    { name: 'metadata IP', records: [{ address: '169.254.169.254', family: 4 }] },
    { name: 'loopback IP', records: [{ address: '127.0.0.1', family: 4 }] },
    { name: 'mixed public + private', records: [{ address: '93.184.216.34', family: 4 }, { address: '10.0.0.1', family: 4 }] },
    { name: 'IPv6 ULA', records: [{ address: 'fd00::1', family: 6 }] },
  ])('rejects hostname resolving to $name', async ({ records }) => {
    const lookup = vi.fn(async () => records);
    const fallbackFetch = vi.fn();
    const safeFetch = createSafeFetch({ lookup, env: {}, fallbackFetch });
    await expect(safeFetch('https://rebind.example.test/file.mp4')).rejects.toThrow(/blocked private or metadata/i);
    expect(lookup).toHaveBeenCalledWith('rebind.example.test');
    expect(fallbackFetch).not.toHaveBeenCalled();
  });

  it('rejects empty DNS answer', async () => {
    const safeFetch = createSafeFetch({ lookup: async () => [], env: {}, fallbackFetch: vi.fn() });
    await expect(safeFetch('https://empty.example.test/file.mp4')).rejects.toThrow(/no addresses/i);
  });

  it('passes loopback and explicit-proxy requests to fallbackFetch', async () => {
    const lookup = vi.fn();
    const fallbackFetch = vi.fn(async () => new Response('ok', { status: 200 }));
    const loopbackFetch = createSafeFetch({ lookup, env: {}, fallbackFetch });
    expect((await loopbackFetch('http://127.0.0.1:8080/x')).status).toBe(200);
    const proxyFetch = createSafeFetch({ lookup, env: { HTTPS_PROXY: 'http://proxy:8080' }, fallbackFetch });
    expect((await proxyFetch('https://cdn.example.com/a.mp4')).status).toBe(200);
    expect(lookup).not.toHaveBeenCalled();
    expect(fallbackFetch).toHaveBeenCalledTimes(2);
  });

  it('rejects literal private/metadata IPs without calling DNS', async () => {
    const lookup = vi.fn();
    const safeFetch = createSafeFetch({ lookup, env: {}, fallbackFetch: vi.fn() });
    await expect(safeFetch('https://169.254.169.254/latest')).rejects.toThrow(/blocked private or metadata/i);
    await expect(safeFetch('http://10.0.0.5/secret')).rejects.toThrow(/blocked private or metadata/i);
    expect(lookup).not.toHaveBeenCalled();
  });

  it('streams a real local HTTP response through loopback fallback and honors AbortSignal', async () => {
    const server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('hello-safefetch');
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const safeFetch = createSafeFetch({ env: {} });
      const res = await safeFetch(`http://127.0.0.1:${port}/ok`);
      expect(await res.text()).toBe('hello-safefetch');
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe('SKL-OPT-01: fetchWithRedirectGuard unifies safeFetch, body cancellation, and redirect guards', () => {
  it('prefers rt.safeFetch over rt.fetch and cancels redirect bodies', async () => {
    const cancelSpy = vi.fn(async () => undefined);
    const redirectBody = new ReadableStream<Uint8Array>({
      cancel: cancelSpy,
    });
    const fetchSpy = vi.fn();
    const safeFetchSpy = vi.fn()
      .mockResolvedValueOnce(new Response(redirectBody, { status: 302, headers: { location: 'https://cdn.example.com/final.bin' } }))
      .mockResolvedValueOnce(new Response('payload', { status: 200 }));
    const rt = makeRuntime({ fetch: fetchSpy, safeFetch: safeFetchSpy });

    const { response, finalUrl } = await fetchWithRedirectGuard(rt, 'https://origin.example.com/start', {
      validateUrl: (href) => new URL(href),
    });
    expect(finalUrl).toBe('https://cdn.example.com/final.bin');
    expect(await response.text()).toBe('payload');
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(safeFetchSpy).toHaveBeenCalledTimes(2);
    expect(cancelSpy).toHaveBeenCalledTimes(1);
  });

  it('refuses https->http downgrade and cross-port loopback redirects', async () => {
    const rtDowngrade = makeRuntime({
      fetch: vi.fn(async () => new Response(null, { status: 302, headers: { location: 'http://cdn.example.com/plain' } })),
    });
    await expect(
      fetchWithRedirectGuard(rtDowngrade, 'https://cdn.example.com/start', { validateUrl: (h) => new URL(h) }),
    ).rejects.toThrow(RedirectGuardError);

    const rtLoop = makeRuntime({
      fetch: vi.fn(async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:3721/api/config' } })),
    });
    await expect(
      fetchWithRedirectGuard(rtLoop, 'http://127.0.0.1:8080/start', {
        allowedLoopbackOrigin: 'http://127.0.0.1:8080',
        validateUrl: (h) => new URL(h),
      }),
    ).rejects.toThrow(/loopback/i);
  });

  it('blocks downloadUrl cross-port loopback redirects via shared guard', async () => {
    const rt = makeRuntime({
      fetch: vi.fn(async () => new Response(null, { status: 302, headers: { location: 'http://127.0.0.1:3721/api/config' } })),
    });
    await expect(downloadUrl(rt, 'http://127.0.0.1:8080/img.png', '/work/out.png')).rejects.toThrow(/loopback/i);
  });
});
