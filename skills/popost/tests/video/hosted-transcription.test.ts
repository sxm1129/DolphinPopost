/**
 * Transcription by popost.ai: the transcriber of a connected account unless POPOST_ASR_CMD names one of your own; paid as
 * images are: priced, then (within what the command confirmed) a job keyed by the sound (a retry reuses it), the WAV
 * uploaded to the signed address, run within what is left and read as the engine's RawTranscript. The platform is the
 * in-memory fake; the CLI part synthesizes a clip with ffmpeg and is skipped without it.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDiskRuntime, type DiskRuntime } from '../../src/testing/disk';
import { createTestRuntime, runCli } from '../../src/testing/memory';
import { runFfmpegOk } from '../../src/video/media/ffmpeg';
import { readWav } from '../../src/video/media/wav';
import { hostedTranscriber, passesBy, rawTranscriptOf, TranscriptionOutcomeUnknown } from '../../src/video/speech/hosted';
import { commandTranscriber, toFrames, transcriberKind } from '../../src/video/speech/index';
import { Wallet } from '../../src/video/wallet';
import { ENV, fakePlatform, wav, type FakeOptions } from './hosted-fake';
import { ffmpegReady } from './read-clips';

const setup = (env: Record<string, string> = {}, o: FakeOptions = {}) => {
  const platform = fakePlatform(o);
  const rt = createTestRuntime({ env: { ...ENV, ...env }, fetchHandler: platform.handler });
  return { rt, platform };
};

describe('which transcriber', () => {
  it('is popost.ai by default with a connected account, one of your own when POPOST_ASR_CMD is set, none without either', async () => {
    const none = createTestRuntime({ env: {} });
    expect([await transcriberKind(none), await commandTranscriber(none)]).toEqual([undefined, undefined]);
    const connected = createTestRuntime({ env: ENV });
    expect(await transcriberKind(connected)).toBe('hosted');
    expect(await commandTranscriber(connected)).toBeDefined();
    expect(await transcriberKind(createTestRuntime({ env: { ...ENV, POPOST_ASR_CMD: 'my-asr' } }))).toBe('own');
    expect(await transcriberKind(createTestRuntime({ env: { POPOST_ASR_CMD: 'my-asr' } }))).toBe('own');
  });

  it('keeps the local command first when POPOST_ASR_CMD is set, with an account connected too', async () => {
    const argv: string[][] = [];
    const { rt, platform } = setup({ POPOST_ASR_CMD: 'my-asr --fast' });
    const local = { ...rt, programs: { parallelism: 1, tempDir: async () => '/scratch', run: async (a: readonly string[]) => {
      argv.push([...a]);
      await rt.fs.writeFile(a[3] ?? '', JSON.stringify({ language: 'en', words: [] }));
      return { code: 0, stdout: new Uint8Array(), stderr: '' };
    } } };
    await local.fs.writeFile('/work/a.wav', wav());
    expect(await (await commandTranscriber(local))?.transcribe('/work/a.wav')).toEqual({ language: 'en', words: [] });
    expect(argv[0]?.slice(0, 2)).toEqual(['my-asr', '--fast']);
    expect(platform.sent).toHaveLength(0);
  });

  it('video doctor names the hosted transcriber when connected, and offers connection when absent', async () => {
    const ready = setup().rt;
    await runCli(ready, ['video', 'doctor']);
    expect(ready.json()).toMatchObject({ tools: { transcribe: 'popost.ai', speak: 'popost.ai' }, hosted: { transcribe: expect.stringContaining('popost.ai transcribes') } });
    expect(JSON.stringify(ready.json().hosted)).not.toMatch(/MAX_CREDITS|budget/);
    expect(ready.json().note).toBeUndefined();
    const own = setup({ POPOST_ASR_CMD: 'my-asr' }).rt;
    await runCli(own, ['video', 'doctor']);
    expect(own.json()).toMatchObject({ tools: { transcribe: 'POPOST_ASR_CMD', speak: 'popost.ai' } });
    const offline = createTestRuntime();
    await runCli(offline, ['video', 'doctor']);
    expect(offline.json()).toMatchObject({ tools: { transcribe: null, speak: null }, connect: expect.stringContaining('popost auth login (recommended)') });
    expect(offline.json().hosted).toBeUndefined();
  });
});

describe('the hosted transcriber', () => {
  it('prices, uploads the plain WAV to the signed address and runs within the budget', async () => {
    const { rt, platform } = setup();
    await rt.fs.writeFile('/work/audio.wav', wav({ seconds: 12, list: true }));
    const raw = await (await commandTranscriber(rt, new Wallet(5)))!.transcribe('/work/audio.wav', 'zh');
    expect(platform.paths()).toEqual(['POST /transcriptions/quote', 'POST /transcriptions', 'POST /transcriptions/t-1/run']);
    expect(platform.sent[0]?.body).toEqual({ seconds: 12 });
    expect(platform.sent[1]?.body).toMatchObject({ sizeBytes: 44 + 12 * 32000, language: 'zh' });
    expect(platform.sent[1]?.body?.operationKey).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(platform.sent[2]?.body).toEqual({ maxCredits: 5 });
    expect(platform.sent.every((s) => s.authorization === 'Bearer test-platform-credential')).toBe(true);
    // The upload: the same sound behind a 44-byte header, typed, and without the platform's credential.
    const put = platform.puts[0]!;
    expect(put).toMatchObject({ contentType: 'audio/wav', authorization: null });
    expect(put.bytes.length).toBe(44 + 12 * 32000);
    expect(readWav(put.bytes)).toMatchObject({ sampleRate: 16000, channels: 1, bitsPerSample: 16, seconds: 12 });
    // Characters stay as they are, punctuation joins the word before it, a Latin word starts a new word.
    expect(raw).toEqual({ language: 'zh', words: [
      { text: '你', start: 0.1, end: 0.3, confidence: 1 }, { text: '好，', start: 0.3, end: 0.5, confidence: 1 },
      { text: ' Hello', start: 0.6, end: 0.9, confidence: 1 }, { text: ' world', start: 0.9, end: 1.2, confidence: 1 },
    ] });
    expect(toFrames(raw, 10).words.map((w) => w.text)).toEqual(['你', '好，', 'Hello', 'world']);
  });

  it('transcribes nothing a command did not confirm', async () => {
    const { rt, platform } = setup();
    await rt.fs.writeFile('/work/a.wav', wav({ seconds: 4 }));
    await expect(hostedTranscriber(rt)!.transcribe('/work/a.wav')).rejects.toThrow('no spending was confirmed for this command; nothing was charged');
    expect(platform.paths()).toEqual(['POST /transcriptions/quote']);
  });

  it('counts the ceiling of the command down and refuses before anything is sent when the rest does not cover a call', async () => {
    const { rt, platform } = setup();
    await rt.fs.writeFile('/work/a.wav', wav({ seconds: 15 }));
    await rt.fs.writeFile('/work/b.wav', wav({ seconds: 2 }));
    const transcriber = hostedTranscriber(rt, new Wallet(3))!;
    await transcriber.transcribe('/work/a.wav');
    expect(platform.jobs.get('t-1')?.charged).toBe(2);
    await expect(transcriber.transcribe('/work/b.wav')).resolves.toBeDefined();
    const before = platform.sent.length;
    await rt.fs.writeFile('/work/c.wav', wav({ seconds: 3 }));
    await expect(transcriber.transcribe('/work/c.wav')).rejects.toThrow('costs 1 credits and 0 of the --max-credits 3 of this command are left');
    expect(platform.paths().slice(before)).toEqual(['POST /transcriptions/quote']);
  });

  it('reads a finished job back for the same sound without charging again', async () => {
    const { rt, platform } = setup();
    await rt.fs.writeFile('/work/a.wav', wav({ seconds: 4 }));
    const first = await hostedTranscriber(rt, new Wallet(2))!.transcribe('/work/a.wav');
    const again = await hostedTranscriber(rt, new Wallet(2))!.transcribe('/work/a.wav');
    expect(again).toEqual(first);
    expect(platform.paths().slice(3)).toEqual(['POST /transcriptions/quote', 'POST /transcriptions', 'GET /transcriptions/t-1']);
    expect(platform.sent[1]?.body?.operationKey).toBe(platform.sent[4]?.body?.operationKey);
    expect(platform.puts).toHaveLength(1);
    // Another language is another job.
    await hostedTranscriber(rt, new Wallet(2))!.transcribe('/work/a.wav', 'en');
    expect(platform.jobs.size).toBe(2);
  });

  it('refuses sound that is not 16 kHz mono 16-bit, and an unknown outcome says how to retry', async () => {
    const { rt, platform } = setup();
    await rt.fs.writeFile('/work/stereo.wav', wav({ channels: 2 }));
    await rt.fs.writeFile('/work/fast.wav', wav({ rate: 48000 }));
    await rt.fs.writeFile('/work/text.wav', 'not a wav');
    await expect(hostedTranscriber(rt, new Wallet(5))!.transcribe('/work/stereo.wav')).rejects.toThrow('16 kHz, one-channel, 16-bit');
    await expect(hostedTranscriber(rt, new Wallet(5))!.transcribe('/work/fast.wav')).rejects.toThrow('16 kHz, one-channel, 16-bit');
    await expect(hostedTranscriber(rt, new Wallet(5))!.transcribe('/work/text.wav')).rejects.toMatchObject({ name: 'ToolError', message: expect.stringContaining('not a WAV') });
    expect(platform.sent).toHaveLength(0);
    // The run is asked three times for the same job, then the error says the same command is safe.
    const broken = clocked({}, { runBroken: true });
    await broken.rt.fs.writeFile('/work/a.wav', wav());
    const failure = hostedTranscriber(broken.rt, new Wallet(5))!.transcribe('/work/a.wav');
    await expect(failure).rejects.toMatchObject({ name: 'ToolError', message: expect.stringContaining('the same sound reuses the same transcription job') });
    await expect(failure).rejects.toThrow('Asked 3 times with the same key. Running the same command again is safe');
    expect(broken.platform.paths().filter((x) => x.endsWith('/run'))).toEqual(Array(3).fill('POST /transcriptions/t-1/run'));
    expect(broken.sleeps).toEqual([2000, 4000]);
  });

  it('keeps a confidence the platform gives and leaves out words without a time', () => {
    expect(rawTranscriptOf('en', [{ text: 'sure', start: 0, end: 0.2, confidence: 0.4 }, { text: '!', start: 0.2, end: 0.3 }]).words).toEqual([{ text: ' sure!', start: 0, end: 0.2, confidence: 0.4 }]);
  });

  it('[Batch6d] reserves budget before concurrent submit, releases on explicit non-charge refusal, and holds on ambiguous or post-submit errors', async () => {
    // 1) Two concurrent calls quoting 2 credits each against a Wallet(2): only one may submit.
    const platform = fakePlatform();
    let firstCreateStarted!: () => void;
    const firstCreateSeen = new Promise<void>((r) => { firstCreateStarted = r; });
    let releaseFirstCreate!: () => void;
    const firstCreateGate = new Promise<void>((r) => { releaseFirstCreate = r; });
    let creates = 0;
    const rt = createTestRuntime({
      env: ENV,
      fetchHandler: async (req) => {
        const url = new URL(req.url);
        if (url.pathname.endsWith('/transcriptions') && req.method === 'POST') {
          creates += 1;
          if (creates === 1) {
            firstCreateStarted();
            await firstCreateGate;
          }
        }
        return platform.handler(req);
      },
    });
    await rt.fs.writeFile('/work/one.wav', wav({ seconds: 12 }));
    await rt.fs.writeFile('/work/two.wav', wav({ seconds: 15 }));
    const wallet = new Wallet(2);
    const transcriber = hostedTranscriber(rt, wallet)!;
    const outcomesPromise = Promise.allSettled([
      transcriber.transcribe('/work/one.wav'),
      transcriber.transcribe('/work/two.wav'),
    ]);
    await firstCreateSeen;
    releaseFirstCreate();
    const outcomes = await outcomesPromise;
    expect(outcomes.map((o) => o.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(wallet.spent).toBe(2);
    expect(platform.jobs.size).toBe(1);
    expect(platform.sent.filter((s) => s.path.endsWith('/run'))).toHaveLength(1);

    // 2) Explicit PopostApiError refusal on run releases the reservation back to the wallet.
    const refusePlatform = fakePlatform();
    const refuseRt = createTestRuntime({
      env: ENV,
      fetchHandler: async (req) => {
        if (new URL(req.url).pathname.endsWith('/run')) {
          return Response.json(
            { success: false, data: null, error: { code: 'CREDIT_LIMIT_EXCEEDED', message: 'Not enough credits.' } },
            { status: 402 },
          );
        }
        return refusePlatform.handler(req);
      },
    });
    await refuseRt.fs.writeFile('/work/refused.wav', wav({ seconds: 12 }));
    const refuseWallet = new Wallet(2);
    await expect(hostedTranscriber(refuseRt, refuseWallet)!.transcribe('/work/refused.wav')).rejects.toThrow(/Not enough credits|credit/i);
    expect(refuseWallet.spent).toBe(0);
    expect(refuseWallet.left).toBe(2);

    // 3) Ambiguous submit error keeps the reservation held so another sound cannot overspend.
    const amb = clocked({}, { cutRuns: [1, 2, 3], runningReads: 3 });
    await amb.rt.fs.writeFile('/work/amb-a.wav', wav({ seconds: 12 }));
    await amb.rt.fs.writeFile('/work/amb-b.wav', wav({ seconds: 12 }));
    const ambWallet = new Wallet(2);
    const ambTranscriber = hostedTranscriber(amb.rt, ambWallet)!;
    await expect(ambTranscriber.transcribe('/work/amb-a.wav')).rejects.toBeInstanceOf(TranscriptionOutcomeUnknown);
    expect(ambWallet.spent).toBe(2);
    expect(ambWallet.left).toBe(0);
    await expect(ambTranscriber.transcribe('/work/amb-b.wav')).rejects.toThrow('0 of the --max-credits 2 of this command are left');

    // 4) Post-submit read failure keeps the reservation held.
    let getReads = 0;
    const pollFailPlatform = fakePlatform({ runningReads: 10 });
    const pollFailRt = createTestRuntime({
      env: ENV,
      now: () => new Date(Date.UTC(2026, 10, 27)),
      sleep: async () => undefined,
      fetchHandler: async (req) => {
        if (req.method === 'GET' && new URL(req.url).pathname.includes('/transcriptions/t-')) {
          getReads += 1;
          return Response.json(
            { success: false, data: null, error: { code: 'UPSTREAM_ERROR', message: 'read failed' } },
            { status: 502 },
          );
        }
        return pollFailPlatform.handler(req);
      },
    });
    await pollFailRt.fs.writeFile('/work/poll.wav', wav({ seconds: 12 }));
    const pollWallet = new Wallet(2);
    await expect(hostedTranscriber(pollFailRt, pollWallet)!.transcribe('/work/poll.wav')).rejects.toThrow();
    expect(getReads).toBe(1);
    expect(pollWallet.spent).toBe(2);
    expect(pollWallet.left).toBe(0);

    // 5) Retrying after a held ambiguous job that ended failed refunds the held reservation.
    const failedAfterAmb = clocked({}, { cutRuns: [1, 2, 3], failRuns: [1], runningReads: 1 });
    await failedAfterAmb.rt.fs.writeFile('/work/fail-amb.wav', wav({ seconds: 4 }));
    const failAmbWallet = new Wallet(2);
    const failAmbTranscriber = hostedTranscriber(failedAfterAmb.rt, failAmbWallet)!;
    await expect(failAmbTranscriber.transcribe('/work/fail-amb.wav')).rejects.toBeInstanceOf(TranscriptionOutcomeUnknown);
    expect(failAmbWallet.spent).toBe(1);
    await expect(failAmbTranscriber.transcribe('/work/fail-amb.wav')).rejects.toThrow('failed; run the same command again to start a new one');
    expect(failAmbWallet.spent).toBe(0);
    expect(failAmbWallet.left).toBe(2);

    // 6) R2: Attempt 1 ambiguous (job stayed 'created') -> Attempt 2 'created' succeeds: reconciles prior hold cleanly.
    const makeCreatedStaysCreated = (chargeCredits: number, ambRuns: number) => {
      let runHits = 0;
      let jobState: 'created' | 'ready' = 'created';
      const inner = fakePlatform({ price: () => 10 });
      const rt = createTestRuntime({
        env: ENV,
        now: () => new Date(Date.UTC(2026, 10, 27)),
        sleep: async () => undefined,
        fetchHandler: async (req) => {
          const url = new URL(req.url);
          if (url.pathname.endsWith('/transcriptions') && req.method === 'POST') {
            return Response.json({
              success: true,
              data: { id: 'j1', uploadUrl: jobState === 'created' ? 'https://uploads.example.test/transcriptions/j1' : null, state: jobState },
              error: null,
            });
          }
          if (url.pathname === '/api/open/v1/transcriptions/j1/run' && req.method === 'POST') {
            runHits += 1;
            if (runHits <= ambRuns * 3) return new Response('<html>origin timed out</html>', { status: 524 });
            jobState = 'ready';
            return Response.json({
              success: true,
              data: {
                id: 'j1',
                state: 'ready',
                language: 'zh',
                seconds: 4,
                chargedCredits: chargeCredits,
                words: [{ text: '你', start: 0.1, end: 0.3 }],
              },
              error: null,
            });
          }
          if (url.pathname === '/api/open/v1/transcriptions/j1' && req.method === 'GET') {
            return Response.json({
              success: true,
              data: {
                id: 'j1',
                state: jobState,
                language: 'zh',
                seconds: 4,
                chargedCredits: chargeCredits,
                words: [{ text: '你', start: 0.1, end: 0.3 }],
              },
              error: null,
            });
          }
          return inner.handler(req);
        },
      });
      return { rt, markReady: () => { jobState = 'ready'; } };
    };

    const stay1 = makeCreatedStaysCreated(7, 1);
    await stay1.rt.fs.writeFile('/work/stay1.wav', wav({ seconds: 4 }));
    const stay1Wallet = new Wallet(20);
    const stay1Tx = hostedTranscriber(stay1.rt, stay1Wallet)!;
    await expect(stay1Tx.transcribe('/work/stay1.wav')).rejects.toBeInstanceOf(TranscriptionOutcomeUnknown);
    expect(stay1Wallet.spent).toBe(10);
    await expect(stay1Tx.transcribe('/work/stay1.wav')).resolves.toMatchObject({ words: [{ text: '你' }] });
    expect(stay1Wallet.spent).toBe(7);

    // 7) R2: Attempt 1 ambiguous -> Attempt 2 'created' ambiguous (accumulates 20) -> Attempt 3 'ready': reconciles both holds to 7.
    const stay2 = makeCreatedStaysCreated(7, 2);
    await stay2.rt.fs.writeFile('/work/stay2.wav', wav({ seconds: 4 }));
    const stay2Wallet = new Wallet(30);
    const stay2Tx = hostedTranscriber(stay2.rt, stay2Wallet)!;
    await expect(stay2Tx.transcribe('/work/stay2.wav')).rejects.toBeInstanceOf(TranscriptionOutcomeUnknown);
    expect(stay2Wallet.spent).toBe(10);
    await expect(stay2Tx.transcribe('/work/stay2.wav')).rejects.toBeInstanceOf(TranscriptionOutcomeUnknown);
    expect(stay2Wallet.spent).toBe(20);
    stay2.markReady();
    await expect(stay2Tx.transcribe('/work/stay2.wav')).resolves.toMatchObject({ words: [{ text: '你' }] });
    expect(stay2Wallet.spent).toBe(7);

    // 8) R2: Attempt 1 ambiguous (10 held) -> Attempt 2 'created' explicit PopostApiError keeps 10 held and releases Attempt 2's 10.
    let expHits = 0;
    const expInner = fakePlatform({ price: () => 10 });
    const expRt = createTestRuntime({
      env: ENV,
      now: () => new Date(Date.UTC(2026, 10, 27)),
      sleep: async () => undefined,
      fetchHandler: async (req) => {
        const url = new URL(req.url);
        if (url.pathname.endsWith('/transcriptions') && req.method === 'POST') {
          return Response.json({
            success: true,
            data: { id: 'j1', uploadUrl: 'https://uploads.example.test/transcriptions/j1', state: 'created' },
            error: null,
          });
        }
        if (url.pathname === '/api/open/v1/transcriptions/j1/run' && req.method === 'POST') {
          expHits += 1;
          if (expHits <= 3) return new Response('<html>origin timed out</html>', { status: 524 });
          return Response.json(
            { success: false, data: null, error: { code: 'CREDIT_LIMIT_EXCEEDED', message: 'Not enough credits.' } },
            { status: 402 },
          );
        }
        return expInner.handler(req);
      },
    });
    await expRt.fs.writeFile('/work/stay3.wav', wav({ seconds: 4 }));
    const expWallet = new Wallet(20);
    const expTx = hostedTranscriber(expRt, expWallet)!;
    await expect(expTx.transcribe('/work/stay3.wav')).rejects.toBeInstanceOf(TranscriptionOutcomeUnknown);
    expect(expWallet.spent).toBe(10);
    await expect(expTx.transcribe('/work/stay3.wav')).rejects.toThrow(/Not enough credits|credit/i);
    expect(expWallet.spent).toBe(10);
  });

  it('[Batch7b] does not double-charge when concurrent calls fail, throw ambiguously, or finish after a job already settled', async () => {
    const deferred = () => {
      let resolve!: () => void;
      const promise = new Promise<void>((r) => { resolve = r; });
      return { promise, resolve };
    };

    const inner = fakePlatform({ price: () => 10 });
    let createCount = 0;
    let runCount = 0;
    let getCount = 0;
    let waitingCount = 0;
    const allInFlightReady = deferred();
    const releaseAfterC2 = deferred();
    const markWaiting = () => {
      waitingCount += 1;
      if (waitingCount === 3) allInFlightReady.resolve();
    };
    const words = [{ text: '你', start: 0.1, end: 0.3 }];

    const rt = createTestRuntime({
      env: ENV,
      now: () => new Date(Date.UTC(2026, 10, 27)),
      sleep: async () => undefined,
      fetchHandler: async (req) => {
        const url = new URL(req.url);
        if (url.pathname.endsWith('/transcriptions') && req.method === 'POST') {
          createCount += 1;
          // C1, C3, C4, C1b get 'created'; C2 sees 'running'; C5 sees 'ready'.
          const state = createCount <= 4 ? 'created' : createCount === 5 ? 'running' : 'ready';
          return Response.json({
            success: true,
            data: { id: 'j1', uploadUrl: state === 'created' ? 'https://uploads.example.test/transcriptions/j1' : null, state },
            error: null,
          });
        }
        if (url.pathname === '/api/open/v1/transcriptions/j1/run' && req.method === 'POST') {
          runCount += 1;
          if (runCount <= 3) {
            return Response.json({
              success: true,
              data: { id: 'j1', state: 'running', language: 'zh', seconds: 4, chargedCredits: 0, words: [] },
              error: null,
            });
          }
          if (runCount === 4) {
            // C1b stalls inside runTranscription, then fails ambiguously (524 x3) after C2 settles.
            markWaiting();
            await releaseAfterC2.promise;
          }
          return new Response('<html>origin timed out</html>', { status: 524 });
        }
        if (url.pathname === '/api/open/v1/transcriptions/j1' && req.method === 'GET') {
          getCount += 1;
          if (getCount === 1) {
            // C1 fails immediately in untilDone so ran holds 10 for j1.
            return Response.json(
              { success: false, data: null, error: { code: 'UPSTREAM_ERROR', message: 'c1 read failed' } },
              { status: 502 },
            );
          }
          if (getCount === 2) {
            // C3 fails in untilDone after C2 settles.
            markWaiting();
            await releaseAfterC2.promise;
            return Response.json(
              { success: false, data: null, error: { code: 'UPSTREAM_ERROR', message: 'c3 read failed' } },
              { status: 502 },
            );
          }
          if (getCount === 3) {
            // C4 completes ready(8) in the run branch after C2 settles.
            markWaiting();
            await releaseAfterC2.promise;
            return Response.json({
              success: true,
              data: { id: 'j1', state: 'ready', language: 'zh', seconds: 4, chargedCredits: 8, words },
              error: null,
            });
          }
          // C2 (getCount === 4) and C5 (getCount === 5) both observe ready(8).
          return Response.json({
            success: true,
            data: { id: 'j1', state: 'ready', language: 'zh', seconds: 4, chargedCredits: 8, words },
            error: null,
          });
        }
        return inner.handler(req);
      },
    });

    await rt.fs.writeFile('/work/race.wav', wav({ seconds: 4 }));
    const wallet = new Wallet(60);
    const tx = hostedTranscriber(rt, wallet)!;

    // 1) C1 fails in untilDone -> holds 10 in ran for j1.
    await expect(tx.transcribe('/work/race.wav')).rejects.toThrow();
    expect(wallet.spent).toBe(10);

    // 2) C3 (will fail in untilDone), C4 (will return ready(8)), and C1b (will throw AmbiguousSubmitError) all enter flight.
    const c3 = tx.transcribe('/work/race.wav');
    const c4 = tx.transcribe('/work/race.wav');
    const c1b = tx.transcribe('/work/race.wav');
    await allInFlightReady.promise;
    expect(wallet.spent).toBe(40);

    // 3) C2 enters early 'running' branch, settles priorHeld (10) + reserved (10) -> 8.
    await expect(tx.transcribe('/work/race.wav')).resolves.toMatchObject({ words: [{ text: '你' }] });
    expect(wallet.spent).toBe(38);

    // 4) C5 enters early 'ready' branch after C2 settled -> releases its duplicate reservation (0 net).
    await expect(tx.transcribe('/work/race.wav')).resolves.toMatchObject({ words: [{ text: '你' }] });
    expect(wallet.spent).toBe(38);

    // 5) Release C3, C4, and C1b after C2 already settled j1.
    releaseAfterC2.resolve();
    const outcomes = await Promise.allSettled([c3, c4, c1b]);
    expect(outcomes[0]?.status).toBe('rejected');
    expect(outcomes[1]?.status).toBe('fulfilled');
    expect(outcomes[2]?.status).toBe('rejected');
    expect(outcomes[2]?.status === 'rejected' && outcomes[2].reason).toBeInstanceOf(TranscriptionOutcomeUnknown);

    expect(wallet.spent).toBe(8);
    expect(wallet.left).toBe(52);

    // Also guard terminal 'failed' discovered by currentJob while another call is still in-flight on that job.
    const failInner = fakePlatform({ price: () => 10 });
    let fCreate = 0;
    const inflightParked = deferred();
    const releaseInflight = deferred();
    const failRt = createTestRuntime({
      env: ENV,
      now: () => new Date(Date.UTC(2026, 10, 27)),
      sleep: async () => undefined,
      fetchHandler: async (req) => {
        const url = new URL(req.url);
        if (url.pathname.endsWith('/transcriptions') && req.method === 'POST') {
          fCreate += 1;
          if (fCreate === 1) {
            return Response.json({ success: true, data: { id: 'j2', uploadUrl: 'https://uploads.example.test/transcriptions/j2', state: 'created' }, error: null });
          }
          if (fCreate === 2) {
            return Response.json({ success: true, data: { id: 'j2', uploadUrl: null, state: 'failed' }, error: null });
          }
          return Response.json({ success: true, data: { id: 'j3', uploadUrl: null, state: 'ready' }, error: null });
        }
        if (url.pathname === '/api/open/v1/transcriptions/j2/run' && req.method === 'POST') {
          return Response.json({ success: true, data: { id: 'j2', state: 'running', language: 'zh', seconds: 4, chargedCredits: 0, words: [] }, error: null });
        }
        if (url.pathname === '/api/open/v1/transcriptions/j2' && req.method === 'GET') {
          inflightParked.resolve();
          await releaseInflight.promise;
          return Response.json({ success: false, data: null, error: { code: 'UPSTREAM_ERROR', message: 'late read failure' } }, { status: 502 });
        }
        if (url.pathname === '/api/open/v1/transcriptions/j3' && req.method === 'GET') {
          return Response.json({ success: true, data: { id: 'j3', state: 'ready', language: 'zh', seconds: 4, chargedCredits: 5, words }, error: null });
        }
        return failInner.handler(req);
      },
    });
    await failRt.fs.writeFile('/work/fail-race.wav', wav({ seconds: 4 }));
    const failWallet = new Wallet(30);
    const failTx = hostedTranscriber(failRt, failWallet)!;
    const inflight = failTx.transcribe('/work/fail-race.wav');
    await inflightParked.promise;
    // Second call walks past failed j2 into ready j3 (charged 0 here since prior CLI ran j3).
    await expect(failTx.transcribe('/work/fail-race.wav')).resolves.toMatchObject({ words: [{ text: '你' }] });
    releaseInflight.resolve();
    await expect(inflight).rejects.toThrow();
    expect(failWallet.spent).toBe(0);
    expect(failWallet.left).toBe(30);
  });
});

/** A runtime whose clock moves only when it sleeps: polls and progress lines are counted, not waited for. */
const clocked = (env: Record<string, string>, o: FakeOptions) => {
  const platform = fakePlatform(o);
  const sleeps: number[] = [];
  let t = Date.UTC(2026, 10, 27);
  const rt = createTestRuntime({ env: { ...ENV, ...env }, fetchHandler: platform.handler, now: () => new Date(t), sleep: async (ms) => { sleeps.push(ms); t += ms; } });
  return { rt, platform, sleeps };
};
const reads = (paths: string[]) => paths.filter((p) => p.startsWith('GET /transcriptions/')).length;

describe('a transcription that runs long', () => {
  it('reads a job the run left running every 3 s until it is ready, with a line on stderr every 30 s, and counts its charge', async () => {
    const { rt, platform, sleeps } = clocked({}, { runningReads: 12 });
    await rt.fs.writeFile('/work/long.wav', wav({ seconds: 12 }));
    const transcriber = hostedTranscriber(rt, new Wallet(3))!;
    expect((await transcriber.transcribe('/work/long.wav', 'zh')).words).toHaveLength(4);
    expect(platform.paths().slice(0, 3)).toEqual(['POST /transcriptions/quote', 'POST /transcriptions', 'POST /transcriptions/t-1/run']);
    expect(reads(platform.paths())).toBe(12);
    expect(sleeps).toEqual(Array(12).fill(3000));
    expect(rt.err).toEqual(['popost.ai is transcribing 12.0 s of sound (30 s so far)\n']);
    // The 2 credits of the job it ran count against the ceiling: 1 is left, and 15 s (2 credits) is refused.
    await rt.fs.writeFile('/work/more.wav', wav({ seconds: 15 }));
    await expect(transcriber.transcribe('/work/more.wav')).rejects.toThrow('1 of the --max-credits 3 of this command are left');
  });

  it('a rerun finds the job running: it waits for it without uploading, running or spending again', async () => {
    // Every run of the command is cut off: it ends unknown, and the next command finds the job.
    const { rt, platform } = clocked({}, { cutRuns: [1, 2, 3], runningReads: 3 });
    await rt.fs.writeFile('/work/a.wav', wav({ seconds: 4 }));
    await expect(hostedTranscriber(rt, new Wallet(1))!.transcribe('/work/a.wav')).rejects.toMatchObject({ name: 'ToolError', message: expect.stringContaining('the same sound reuses the same transcription job') });
    expect(platform.jobs.get('t-1')?.state).toBe('running');
    const again = hostedTranscriber(rt, new Wallet(1))!;
    const before = platform.sent.length;
    expect((await again.transcribe('/work/a.wav')).words).toHaveLength(4);
    expect(platform.paths().slice(before)).toEqual(['POST /transcriptions/quote', 'POST /transcriptions', 'GET /transcriptions/t-1', 'GET /transcriptions/t-1', 'GET /transcriptions/t-1']);
    expect(platform.puts).toHaveLength(1);
    // Nothing of the ceiling was spent on it: another sound of 1 credit still fits.
    await rt.fs.writeFile('/work/b.wav', wav({ seconds: 5 }));
    await expect(again.transcribe('/work/b.wav')).resolves.toBeDefined();
  });

  it('a run whose answer is cut off is asked again for the same job within the command, and is charged once', async () => {
    const { rt, platform, sleeps } = clocked({}, { cutRuns: [1], runningReads: 3 });
    await rt.fs.writeFile('/work/a.wav', wav({ seconds: 4 }));
    expect((await hostedTranscriber(rt, new Wallet(1))!.transcribe('/work/a.wav')).words).toHaveLength(4);
    const runs = platform.sent.filter((x) => x.path.endsWith('/run'));
    expect(runs.map((x) => [x.path, x.body])).toEqual([['/transcriptions/t-1/run', { maxCredits: 1 }], ['/transcriptions/t-1/run', { maxCredits: 1 }]]);
    expect([platform.jobs.size, platform.puts.length, platform.account.charged, sleeps[0]]).toEqual([1, 1, 1, 2000]);
  });

  it('a sound tried again in the same command finds the job its lost run made, and counts that charge once', async () => {
    // Every answer of the run is cut off: the outcome stays unknown, and the clip is tried again (speech-check does).
    const { rt, platform } = clocked({}, { cutRuns: [1, 2, 3], runningReads: 3 });
    await rt.fs.writeFile('/work/a.wav', wav({ seconds: 4 }));
    const wallet = new Wallet(2);
    const transcriber = hostedTranscriber(rt, wallet)!;
    const lost = transcriber.transcribe('/work/a.wav');
    await expect(lost).rejects.toBeInstanceOf(TranscriptionOutcomeUnknown);
    await expect(lost).rejects.toMatchObject({ name: 'ToolError' });
    expect(passesBy(await lost.catch((e: unknown) => e))).toBe(true);
    expect((await transcriber.transcribe('/work/a.wav')).words).toHaveLength(4);
    // One job, one upload, one charge on the platform, and the same one in the command's count.
    expect([platform.jobs.size, platform.puts.length, platform.account.charged, wallet.spent]).toEqual([1, 1, 1, 1]);
    // The same sound read back again (another clip with the same sound) charges nothing more, here or there.
    await transcriber.transcribe('/work/a.wav');
    expect([platform.account.charged, wallet.spent]).toEqual([1, 1]);
  });

  it('waits as long as a rate limit asks, and reports a failed job', async () => {
    const limited = clocked({}, { runningReads: 2, limitFirstRead: 7 });
    await limited.rt.fs.writeFile('/work/a.wav', wav({ seconds: 2 }));
    await hostedTranscriber(limited.rt, new Wallet(5))!.transcribe('/work/a.wav');
    expect(limited.sleeps).toEqual([3000, 7000, 3000]);
    const failing = clocked({}, { runningReads: 2, failRuns: [1] });
    await failing.rt.fs.writeFile('/work/a.wav', wav({ seconds: 2 }));
    await expect(hostedTranscriber(failing.rt, new Wallet(5))!.transcribe('/work/a.wav')).rejects.toThrow('failed; run the same command again to start a new one');
  });

  it('a rerun after a failed job starts one new job, and a rerun after that finds the new job', async () => {
    const { rt, platform } = clocked({}, { runningReads: 2, failRuns: [1], cutRuns: [2, 3, 4] });
    await rt.fs.writeFile('/work/a.wav', wav({ seconds: 4 }));
    await expect(hostedTranscriber(rt, new Wallet(5))!.transcribe('/work/a.wav')).rejects.toThrow('failed; run the same command again to start a new one');
    expect(platform.jobs.get('t-1')?.state).toBe('failed');
    const creates = () => platform.sent.filter((x) => x.path === '/transcriptions').map((x) => String(x.body?.operationKey));
    // First rerun: the key of the sound answers failed; the next key, made from the failed job, makes t-2, which is cut off.
    await expect(hostedTranscriber(rt, new Wallet(5))!.transcribe('/work/a.wav')).rejects.toThrow('the same sound reuses the same transcription job');
    expect(platform.jobs.size).toBe(2);
    expect(platform.jobs.get('t-2')?.state).toBe('running');
    const [first, again, next] = creates();
    expect(again).toBe(first);
    expect(next).not.toBe(first);
    // Second rerun: the same walk finds t-2 and waits for it, with no upload, run or new job.
    const before = platform.sent.length;
    expect((await hostedTranscriber(rt, new Wallet(5))!.transcribe('/work/a.wav')).words).toHaveLength(4);
    expect(platform.paths().slice(before)).toEqual(['POST /transcriptions/quote', 'POST /transcriptions', 'POST /transcriptions', 'GET /transcriptions/t-2', 'GET /transcriptions/t-2']);
    expect(creates().slice(3)).toEqual([first, next]);
    expect(platform.jobs.size).toBe(2);
    expect(platform.puts).toHaveLength(2);
    // t-1 ran once; t-2's cut run was asked three times, for the same job.
    expect(platform.paths().filter((x) => x.endsWith('/run'))).toEqual(['POST /transcriptions/t-1/run', ...Array(3).fill('POST /transcriptions/t-2/run')]);
  });

  it('steps past at most 5 failed jobs, then gives up on the sound without uploading', async () => {
    const { rt, platform } = clocked({}, { failAtCreate: true });
    await rt.fs.writeFile('/work/a.wav', wav({ seconds: 4 }));
    await expect(hostedTranscriber(rt, new Wallet(5))!.transcribe('/work/a.wav')).rejects.toThrow('failed to transcribe this sound 6 times');
    expect(platform.paths()).toEqual(['POST /transcriptions/quote', ...Array(6).fill('POST /transcriptions')]);
    expect(new Set(platform.sent.slice(1).map((x) => x.body?.operationKey)).size).toBe(6);
    expect(platform.puts).toHaveLength(0);
  });

  it('stops waiting after 30 min, and refuses more than 30 min of sound before anything is sent', async () => {
    const { rt, platform, sleeps } = clocked({}, { runningReads: 1_000_000 });
    await rt.fs.writeFile('/work/a.wav', wav({ seconds: 2 }));
    await expect(hostedTranscriber(rt, new Wallet(5))!.transcribe('/work/a.wav')).rejects.toThrow('still running after 30 min');
    expect(sleeps.reduce((a, b) => a + b, 0)).toBe(30 * 60_000);
    expect(rt.err.length).toBeLessThanOrEqual(60);
    expect(reads(platform.paths())).toBe(600);
    const long = clocked({}, {});
    await long.rt.fs.writeFile('/work/long.wav', wav({ seconds: 30 * 60 + 1 }));
    await expect(hostedTranscriber(long.rt, new Wallet(500))!.transcribe('/work/long.wav')).rejects.toThrow('at most 30 min of sound');
    expect(long.platform.sent).toHaveLength(0);
  });
});

const ok = await ffmpegReady();

describe.skipIf(!ok)('popost video transcript through popost.ai', () => {
  let rt: DiskRuntime;
  const platform = fakePlatform();
  beforeAll(async () => {
    rt = await createDiskRuntime({ fetchHandler: platform.handler, env: ENV });
    await runFfmpegOk(rt, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=64x64:r=10:d=3', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=3',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', rt.path.join(rt.dir, 'clip.mp4')]);
  }, 60_000);
  afterAll(() => rt.cleanup());

  it('--quote prices the sound for free; without --confirm the price comes back with exit code 3; with it the words', async () => {
    expect((await runCli(rt, ['video', 'transcript', 'clip.mp4', '--quote'])).code).toBe(0);
    expect(rt.json()).toMatchObject({ ok: true, sound: true, credits: 1, chargedCredits: 0, next: expect.stringContaining('--confirm --max-credits') });
    expect(Number(rt.json().seconds)).toBeCloseTo(3, 1);
    expect(platform.paths()).toEqual(['POST /transcriptions/quote']);
    expect((await runCli(rt, ['video', 'transcript', 'clip.mp4'])).code).toBe(3);
    expect(rt.json()).toMatchObject({ ok: false, confirm: { credits: 1, items: [{ kind: 'transcription', credits: 1 }] }, next: expect.stringContaining('Nothing was charged') });
    expect(platform.paths().slice(1)).toEqual(['POST /transcriptions/quote']);
    expect((await runCli(rt, ['video', 'transcript', 'clip.mp4', '--language', 'zh', '--confirm', '--max-credits', '1'])).code).toBe(0);
    expect(rt.json()).toMatchObject({ ok: true, sound: true, words: 4, language: 'zh', chargedCredits: 1 });
    expect(platform.paths().slice(2)).toEqual(['POST /transcriptions/quote', 'POST /transcriptions/quote', 'POST /transcriptions', 'POST /transcriptions/t-1/run']);
  });
});
