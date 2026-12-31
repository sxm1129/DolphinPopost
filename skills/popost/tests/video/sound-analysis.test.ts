/**
 * The hosted sound analysis (sound/analysis.ts) against the in-memory platform: priced first, run within the wallet,
 * read back without a second charge, and every way it can be missing (no account, an older server, too long, a
 * failure, a wallet that does not cover it) is a record that says why, never the end of the reading.
 */
import { describe, expect, it } from 'vitest';
import { sha256 } from '../../src/core/util';
import { createTestRuntime } from '../../src/testing/memory';
import { planAnalysis, runAnalysis, type HeardSound } from '../../src/video/sound/analysis';
import { soundFileOf } from '../../src/video/sound/reading';
import { Wallet } from '../../src/video/wallet';
import { ENV, fakePlatform, wav, type FakeOptions } from './hosted-fake';

const RESULT = { music: { present: true, genre: 'lo-fi', mood: 'calm', tempo: 'slow', bpm: 80, instruments: ['piano'], vocals: 'none', sections: [] }, ambience: { present: false }, effects: [{ at: 1.5, what: 'a click', kind: 'click' }], speech: { present: false, kind: 'none', languages: [] }, summary: 'Calm music.' };
const sound = (seconds = 30): HeardSound => { const bytes = wav({ seconds }); return { bytes, sha256: sha256(bytes), seconds }; };
const setup = (o: FakeOptions = {}, env: Record<string, string> = ENV) => {
  const platform = fakePlatform({ balance: 100, ...o });
  return { platform, rt: createTestRuntime({ env, fetchHandler: platform.handler, sleep: async () => undefined }) };
};

describe('the hosted sound analysis', () => {
  it('is priced by its length before anything is uploaded', async () => {
    const { rt, platform } = setup({ soundAnalysis: RESULT });
    const plan = await planAnalysis(rt, sound(30));
    expect(plan).toMatchObject({ kind: 'run', credits: 6, item: { kind: 'sound-analysis', credits: 6, seconds: 30 } });
    expect((await planAnalysis(rt, sound(60)) as { credits: number }).credits).toBe(7);
    expect(platform.paths()).toEqual(['POST /sound-analyses/quote', 'POST /sound-analyses/quote']);
    expect(platform.puts).toHaveLength(0);
  });

  it('uploads the WAV, runs within the wallet and returns the result; the same sound again is read back for nothing', async () => {
    const { rt, platform } = setup({ soundAnalysis: RESULT });
    const wallet = new Wallet(10);
    const record = await runAnalysis(rt, sound(), wallet);
    expect(record).toMatchObject({ status: 'done', id: 'sa-1', chargedCredits: 6 });
    expect(record.result?.music).toMatchObject({ present: true, genre: 'lo-fi', bpm: 80, vocals: 'none' });
    expect(wallet.spent).toBe(6);
    expect(platform.puts[0]).toMatchObject({ contentType: 'audio/wav', authorization: null });
    expect(platform.sent.find((s) => s.path.endsWith('/run'))?.body).toEqual({ maxCredits: 10 });
    const again = await runAnalysis(rt, sound(), new Wallet(0));
    expect(again).toMatchObject({ status: 'done', chargedCredits: 0 });
    expect(platform.account.charged).toBe(6);
  });

  it('keeps the reading of a sound.json that is there for the same sound', async () => {
    const { rt, platform } = setup({ soundAnalysis: RESULT });
    const s = sound();
    const before = soundFileOf({ hasAudio: true, audioSha256: s.sha256, analysis: await runAnalysis(rt, s, new Wallet(10)) });
    const sent = platform.sent.length;
    expect(await planAnalysis(rt, s, { before: JSON.parse(JSON.stringify(before)) })).toMatchObject({ kind: 'kept', record: { status: 'done', chargedCredits: 0 } });
    expect(platform.sent).toHaveLength(sent);
    // Another sound is another reading.
    expect((await planAnalysis(rt, sound(12), { before })).kind).toBe('run');
  });

  it('says why nobody listened: skipped, no account, an older server, a sound too long, silence', async () => {
    const { rt } = setup({ soundAnalysis: RESULT });
    expect(await planAnalysis(rt, sound(), { skip: true })).toEqual({ kind: 'none', record: { status: 'skipped' } });
    expect(await planAnalysis(rt, undefined)).toEqual({ kind: 'none', record: { status: 'silent' } });
    expect((await planAnalysis(rt, { ...sound(1), seconds: 700 })).kind === 'none').toBe(true);
    expect(await planAnalysis(createTestRuntime({ env: {} }), sound())).toEqual({ kind: 'none', record: { status: 'no-account' } });
    const old = setup({ soundAnalysis: 'missing' });
    expect(await planAnalysis(old.rt, sound())).toEqual({ kind: 'none', record: { status: 'unavailable' } });
    expect(await runAnalysis(old.rt, sound(), new Wallet(10))).toEqual({ status: 'unavailable' });
  });

  it('records a failed job and a wallet that does not cover the price as a failure, charging nothing', async () => {
    const failing = setup({ soundAnalysis: 'fails' });
    const failingWallet = new Wallet(10);
    expect(await runAnalysis(failing.rt, sound(), failingWallet)).toMatchObject({ status: 'failed', chargedCredits: 0 });
    expect(failingWallet.spent).toBe(0);
    expect(failing.platform.account.charged).toBe(0);
    const { rt, platform } = setup({ soundAnalysis: RESULT });
    const short = await runAnalysis(rt, sound(), new Wallet(3));
    expect(short.status).toBe('failed');
    expect(short.why).toContain('costs 6 credits');
    expect(platform.puts).toHaveLength(0);
    expect(platform.account.charged).toBe(0);
  });

  it('holds the wallet reservation on an ambiguous run failure so later calls cannot exceed --max-credits', async () => {
    let runCalls = 0;
    const base = fakePlatform({ balance: 100, soundAnalysis: RESULT });
    const rt = createTestRuntime({
      env: ENV,
      sleep: async () => undefined,
      fetchHandler: async (request) => {
        if (new URL(request.url).pathname.endsWith('/run')) {
          runCalls += 1;
          return new Response('<html>gateway timeout</html>', { status: 504 });
        }
        return base.handler(request);
      },
    });
    const wallet = new Wallet(6);
    const first = await runAnalysis(rt, sound(30), wallet);
    expect(first.status).toBe('failed');
    expect(first.id).toBe('sa-1');
    expect(first.chargedCredits).toBeUndefined();
    expect(runCalls).toBe(3);
    expect(wallet.spent).toBe(6);
    expect(wallet.left).toBe(0);
    const second = await runAnalysis(rt, sound(12), wallet);
    expect(second.status).toBe('failed');
    expect(second.why).toContain('0 of the --max-credits 6 of this command are left');
    expect(runCalls).toBe(3);
    expect(base.puts).toHaveLength(1);
  });

  it('holds the wallet reservation when polling a submitted running job times out', async () => {
    let clock = 0;
    let runCalls = 0;
    const base = fakePlatform({ balance: 100, soundAnalysis: RESULT });
    const rt = createTestRuntime({
      env: ENV,
      now: () => new Date(clock),
      sleep: async () => { clock += 6 * 60_000; },
      fetchHandler: async (request) => {
        const pathname = new URL(request.url).pathname;
        if (pathname.endsWith('/run')) {
          runCalls += 1;
          return Response.json({ success: true, data: { id: 'sa-1', state: 'running', seconds: 30, chargedCredits: 0, failure: null, result: null }, error: null });
        }
        if (request.method === 'GET' && pathname.endsWith('/sound-analyses/sa-1')) {
          return Response.json({ success: true, data: { id: 'sa-1', state: 'running', seconds: 30, chargedCredits: 0, failure: null, result: null }, error: null });
        }
        return base.handler(request);
      },
    });
    const wallet = new Wallet(6);
    const first = await runAnalysis(rt, sound(30), wallet);
    expect(first.status).toBe('failed');
    expect(first.id).toBe('sa-1');
    expect(first.chargedCredits).toBeUndefined();
    expect(first.why).toContain('still running after 5 min');
    expect(wallet.spent).toBe(6);
    expect(wallet.left).toBe(0);
    const second = await runAnalysis(rt, sound(12), wallet);
    expect(second.status).toBe('failed');
    expect(second.why).toContain('0 of the --max-credits 6 of this command are left');
    expect(runCalls).toBe(1);
    expect(base.puts).toHaveLength(1);
  });

  it('preserves job id and server-reported chargedCredits on poll timeout and avoids fabricating credits on non-terminal state', async () => {
    // Retry after failed job keeps the new job id (sa-2), not the old failed id (sa-old).
    const retryBase = fakePlatform({ balance: 100, soundAnalysis: RESULT });
    let startCalls = 0;
    const retryClock = { t: 0 };
    const retryRt = createTestRuntime({
      env: ENV,
      now: () => new Date(retryClock.t),
      sleep: async () => { retryClock.t += 6 * 60_000; },
      fetchHandler: async (request) => {
        const pathname = new URL(request.url).pathname;
        if (request.method === 'POST' && pathname.endsWith('/sound-analyses')) {
          startCalls += 1;
          return Response.json({
            success: true,
            data: startCalls === 1
              ? { id: 'sa-old', state: 'failed', uploadUrl: null }
              : { id: 'sa-2', state: 'created', uploadUrl: null },
            error: null,
          });
        }
        if (pathname.endsWith('/run')) {
          return Response.json({ success: true, data: { id: 'sa-2', state: 'running', seconds: 30, chargedCredits: 6, failure: null, result: null }, error: null });
        }
        if (request.method === 'GET' && pathname.endsWith('/sound-analyses/sa-2')) {
          return Response.json({ success: true, data: { id: 'sa-2', state: 'running', seconds: 30, chargedCredits: 6, failure: null, result: null }, error: null });
        }
        return retryBase.handler(request);
      },
    });
    const retryWallet = new Wallet(6);
    const timedOut = await runAnalysis(retryRt, sound(30), retryWallet);
    expect(timedOut).toMatchObject({ status: 'failed', id: 'sa-2', chargedCredits: 6 });
    expect([retryWallet.spent, retryWallet.left]).toEqual([6, 0]);

    const pendingBase = fakePlatform({ balance: 100, soundAnalysis: RESULT });
    const pendingRt = createTestRuntime({
      env: ENV,
      sleep: async () => undefined,
      fetchHandler: async (request) => {
        if (new URL(request.url).pathname.endsWith('/run')) {
          return Response.json({ success: true, data: { id: 'sa-pending', state: 'pending', seconds: 30, failure: null, result: null }, error: null });
        }
        return pendingBase.handler(request);
      },
    });
    const pendingWallet = new Wallet(6);
    const pending = await runAnalysis(pendingRt, sound(30), pendingWallet);
    expect(pending.status).toBe('failed');
    expect(pending.id).toBe('sa-pending');
    expect(pending.chargedCredits).toBeUndefined();
    expect([pendingWallet.spent, pendingWallet.left]).toEqual([6, 0]);
  });

  it('reports chargedCredits 0 when polling a reused running job times out after seeing the original charge', async () => {
    const reuseBase = fakePlatform({ balance: 100, soundAnalysis: RESULT });
    const clock = { t: 0 };
    let pollCalls = 0;
    const rt = createTestRuntime({
      env: ENV,
      now: () => new Date(clock.t),
      sleep: async () => { clock.t += 6 * 60_000; },
      fetchHandler: async (request) => {
        const pathname = new URL(request.url).pathname;
        if (request.method === 'POST' && pathname.endsWith('/sound-analyses')) {
          return Response.json({
            success: true,
            data: { id: 'sa-1', state: 'running', uploadUrl: null },
            error: null,
          });
        }
        if (request.method === 'GET' && pathname.endsWith('/sound-analyses/sa-1')) {
          pollCalls += 1;
          return Response.json({
            success: true,
            data: { id: 'sa-1', state: 'running', seconds: 30, chargedCredits: 6, failure: null, result: null },
            error: null,
          });
        }
        return reuseBase.handler(request);
      },
    });
    const wallet = new Wallet(6);
    const timedOut = await runAnalysis(rt, sound(30), wallet);
    expect(pollCalls).toBe(1);
    expect(timedOut).toMatchObject({ status: 'failed', id: 'sa-1', chargedCredits: 0 });
    expect(timedOut.why).toContain('still running after 5 min');
    expect([wallet.spent, wallet.left]).toEqual([0, 6]);
    expect(reuseBase.puts).toHaveLength(0);
  });

  it('releases the wallet reservation on an explicit 4xx run refusal and after a failed upload', async () => {
    let failFirstRun = true;
    let failFirstUpload = true;
    const base = fakePlatform({ balance: 100, soundAnalysis: RESULT });
    const rt = createTestRuntime({
      env: ENV,
      sleep: async () => undefined,
      fetchHandler: async (request) => {
        const url = new URL(request.url);
        if (request.method === 'PUT' && failFirstUpload) {
          failFirstUpload = false;
          return new Response('<html>bad request</html>', { status: 400 });
        }
        if (url.pathname.endsWith('/run') && failFirstRun) {
          failFirstRun = false;
          return Response.json({ success: false, data: null, error: { code: 'INVALID_REQUEST', message: 'bad audio' } }, { status: 400 });
        }
        return base.handler(request);
      },
    });
    const wallet = new Wallet(6);
    expect((await runAnalysis(rt, sound(30), wallet)).status).toBe('failed');
    expect([wallet.spent, wallet.left]).toEqual([0, 6]);
    expect((await runAnalysis(rt, sound(30), wallet)).status).toBe('failed');
    expect([wallet.spent, wallet.left]).toEqual([0, 6]);
    expect(await runAnalysis(rt, sound(30), wallet)).toMatchObject({ status: 'done', chargedCredits: 6 });
    expect([wallet.spent, wallet.left]).toEqual([6, 0]);
    expect(base.sent.find((s) => s.path.endsWith('/run'))?.body).toEqual({ maxCredits: 6 });
  });

  it('reserves before uploading so concurrent analyses cannot exceed --max-credits', async () => {
    let runCalls = 0;
    const base = fakePlatform({ balance: 100, soundAnalysis: RESULT });
    const rt = createTestRuntime({
      env: ENV,
      sleep: async () => undefined,
      fetchHandler: async (request) => {
        if (new URL(request.url).pathname.endsWith('/run')) runCalls += 1;
        return base.handler(request);
      },
    });
    const wallet = new Wallet(10);
    const results = await Promise.all([runAnalysis(rt, sound(30), wallet), runAnalysis(rt, sound(12), wallet)]);
    expect(results.filter((r) => r.status === 'done')).toHaveLength(1);
    const blocked = results.find((r) => r.status === 'failed');
    expect(blocked?.why).toContain('4 of the --max-credits 10 of this command are left');
    expect([runCalls, wallet.spent, wallet.left]).toEqual([1, 6, 4]);
  });
});
