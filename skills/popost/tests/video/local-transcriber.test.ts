/**
 * The local transcriber and the work that goes on without credits (src/video/speech/local.ts, src/video/afford.ts):
 * which transcriber a command gets, what `popost video transcriber prepare | status | remove` do, and that describe
 * and the final render never stop for a balance that does not cover popost.ai's part while an account that can pay
 * still sees the price first. No test downloads anything or runs a model: the programs prepare starts are recorded
 * and answered by a fake, and the platform is the in-memory one. The parts that read a video are skipped without ffmpeg.
 */
import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { sha256 } from '../../src/core/util';
import type { LocalPrograms, Runtime, SelfInstall } from '../../src/runtime';
import { createDiskRuntime, type DiskRuntime } from '../../src/testing/disk';
import { createTestRuntime, runCli } from '../../src/testing/memory';
import { hasFfmpeg, runFfmpegOk } from '../../src/video/media/ffmpeg';
import { speechGate } from '../../src/video/sound/speech-gate';
import { commandTranscriber, transcriberKind } from '../../src/video/speech/index';
import { localState, MODELS, MODELS_URL_ENV, modelUrl, RUNTIME } from '../../src/video/speech/local';
import { ENV, fakePlatform, wav } from './hosted-fake';

const HOME = '/home/u/.popost';
const DIR = HOME + '/transcriber';
const NODE = '/opt/node/bin/node';
const install = { execPath: NODE } as SelfInstall;

/** A machine whose programs are recorded; `answer` does what the real program would leave on the disk. */
const machine = (env: Record<string, string>, answer?: (argv: readonly string[], rt: Runtime) => Promise<number | void>) => {
  const ran: string[][] = [];
  const base = createTestRuntime({ env: { POPOST_HOME: HOME, ...env } });
  const programs: LocalPrograms = {
    parallelism: 2,
    tempDir: async () => '/scratch',
    run: async (argv) => {
      ran.push([...argv]);
      const code = (await answer?.(argv, base)) ?? 0;
      return { code, stdout: new Uint8Array(), stderr: code ? 'it broke' : '' };
    },
  };
  const rt = Object.assign(base, { programs, install, homeDir: '/home/u' });
  return { rt, ran };
};

/** What npm, the downloader and tar leave behind. */
const installs = async (argv: readonly string[], rt: Runtime): Promise<void> => {
  if (argv.includes('install')) await rt.fs.writeFile(DIR + '/node_modules/' + RUNTIME.name + '/package.json', JSON.stringify({ version: RUNTIME.version }));
  if (argv[1]?.endsWith('fetch.cjs')) await rt.fs.writeFile(argv[3] ?? '', 'bytes');
  if (argv[0] === 'tar') for (const m of MODELS) if (argv[2]?.endsWith(m.file)) for (const f of m.needs) await rt.fs.writeFile(argv[4] + '/' + f, 'model');
};

const prepared = async (rt: Runtime, light = false): Promise<void> =>
  rt.fs.writeFile(DIR + '/state.json', JSON.stringify({ version: 1, runtime: RUNTIME.version, clock: 'clock-dir', ...(light ? {} : { text: 'text-dir' }) }));

describe('which transcriber hears', () => {
  it('is your own first, then the prepared local one, then popost.ai with an account, else none', async () => {
    const { rt } = machine(ENV);
    expect(await transcriberKind(rt)).toBe('hosted');
    await prepared(rt);
    expect(await transcriberKind(rt)).toBe('local');
    expect(await transcriberKind(Object.assign(machine({}).rt))).toBeUndefined();
    const own = machine({ ...ENV, POPOST_ASR_CMD: 'my-asr' });
    await prepared(own.rt);
    expect(await transcriberKind(own.rt)).toBe('own');
    // A half-finished preparation (no state file) and a host that is not a program of its own are not "prepared".
    const inProcess = createTestRuntime({ homeDir: '/home/u', env: { POPOST_HOME: HOME, ...ENV } });
    await prepared(inProcess);
    expect([await localState(inProcess), await transcriberKind(inProcess)]).toEqual([undefined, 'hosted']);
  });

  it('runs the packaged script with the Node of the CLI and the directory of the models, and asks popost.ai nothing', async () => {
    const platform = fakePlatform({ balance: 0 });
    const { rt, ran } = machine(ENV, async (argv, r) => r.fs.writeFile(argv[3] ?? '', JSON.stringify({ language: 'zh', words: [{ text: '好', start: 0.1, end: 0.3, confidence: 0.9 }] })));
    Object.assign(rt, { fetch: createTestRuntime({ env: ENV, fetchHandler: platform.handler }).fetch });
    await prepared(rt);
    await rt.fs.writeFile('/work/a.wav', wav());
    const heard = await (await commandTranscriber(rt))?.transcribe('/work/a.wav', 'zh');
    expect(heard).toEqual({ language: 'zh', words: [{ text: '好', start: 0.1, end: 0.3, confidence: 0.9 }] });
    expect(ran[0]?.[0]).toBe(NODE);
    expect(ran[0]?.[1]).toMatch(/assets[\\/]video[\\/]local-transcriber[\\/]transcribe\.cjs$/);
    expect(ran[0]?.slice(2)).toEqual(['/work/a.wav', '/scratch/out.json', 'zh']);
    expect(platform.sent).toHaveLength(0);
  });

  it('says what the transcriber said when it stops', async () => {
    const { rt } = machine({}, async () => 1);
    await prepared(rt);
    await rt.fs.writeFile('/work/a.wav', wav());
    await expect((await commandTranscriber(rt))?.transcribe('/work/a.wav')).rejects.toThrow(/The local transcriber stopped \(exit 1\): it broke.*transcriber remove, then popost video transcriber prepare/);
  });

  it('rejects non-finite, non-numeric, negative, and inverted word timestamps before toFrames', async () => {
    const badJsonCases = [
      '{"language":"en","words":[{"text":"hi","start":1e309,"end":1,"confidence":0.9}]}',
      '{"language":"en","words":[{"text":"hi","start":0,"end":1e309,"confidence":0.9}]}',
      '{"language":"en","words":[{"text":"hi","start":-1e309,"end":1,"confidence":0.9}]}',
      '{"language":"en","words":[{"text":"hi","start":0,"end":1,"confidence":1e309}]}',
      '{"language":"en","words":[{"text":"hi","start":"0.1","end":0.3,"confidence":0.9}]}',
      '{"language":"en","words":[{"text":"hi","start":-0.1,"end":0.3,"confidence":0.9}]}',
      '{"language":"en","words":[{"text":"hi","start":0.5,"end":0.2,"confidence":0.9}]}',
      '{"language":"en","words":[null]}',
    ];
    for (const payload of badJsonCases) {
      const { rt } = machine({}, async (argv, r) => r.fs.writeFile(argv[3] ?? '', payload));
      await prepared(rt);
      await rt.fs.writeFile('/work/a.wav', wav());
      await expect((await commandTranscriber(rt))?.transcribe('/work/a.wav')).rejects.toThrow(/not \{ language, words \}/);
    }

    const { rt } = machine({}, async (argv, r) => r.fs.writeFile(argv[3] ?? '', '{}'));
    await prepared(rt);
    await rt.fs.writeFile('/work/a.wav', wav());
    const transcriber = await commandTranscriber(rt);
    expect(transcriber).toBeDefined();
    const parseSpy = vi.spyOn(JSON, 'parse').mockReturnValueOnce({
      language: 'en',
      words: [{ text: 'hi', start: Number.NaN, end: 0.3, confidence: 0.9 }],
    });
    try {
      await expect(transcriber!.transcribe('/work/a.wav')).rejects.toThrow(/not \{ language, words \}/);
    } finally {
      parseSpy.mockRestore();
    }
  });
});

describe('popost video transcriber', () => {
  it('prepare installs the pinned runtime, downloads each model with its size and checksum, unpacks it, and writes the state last', async () => {
    const { rt, ran } = machine({}, installs);
    expect((await runCli(rt, ['video', 'transcriber', 'prepare'])).code).toBe(0);
    const npm = ran.find((a) => a.includes('install'));
    expect(npm?.slice(-7)).toEqual(['install', '--prefix', DIR, '--no-audit', '--no-fund', '--ignore-scripts', '--save-exact', RUNTIME.name + '@' + RUNTIME.version].slice(-7));
    const fetched = ran.filter((a) => a[1]?.endsWith('fetch.cjs'));
    expect(fetched.map((a) => a.slice(2))).toEqual(MODELS.map((m) => ['https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/' + m.file, DIR + '/models/' + m.file, m.sha256, String(m.bytes)]));
    expect(ran.filter((a) => a[0] === 'tar')).toHaveLength(2);
    expect(await localState(rt)).toMatchObject({ version: 1, runtime: RUNTIME.version, text: expect.stringContaining('qwen3-asr') });
    expect(rt.json()).toMatchObject({ ok: true, prepared: 'full', dir: DIR, downloaded: ['Silero VAD', 'SenseVoice Small', 'Qwen3-ASR 0.6B'], models: [{ model: 'Silero VAD' }, { model: 'SenseVoice Small', by: 'FunAudioLLM (Alibaba Group)' }, { model: 'Qwen3-ASR 0.6B', license: 'Apache-2.0' }] });
    // The archives are deleted once unpacked, and a second run downloads nothing.
    expect(await rt.fs.stat(DIR + '/models/' + MODELS[2]?.file)).toBeNull();
    ran.length = 0;
    expect((await runCli(rt, ['video', 'transcriber', 'prepare'])).code).toBe(0);
    expect(ran.filter((a) => a[1]?.endsWith('fetch.cjs') || a.includes('install'))).toEqual([]);
    expect(rt.json()).toMatchObject({ downloaded: [] });
  });

  it('prepare --light leaves the text model out, a later prepare adds it, and a mirror is taken from the environment', async () => {
    const { rt, ran } = machine({ [MODELS_URL_ENV]: 'https://mirror.example/models/' }, installs);
    expect((await runCli(rt, ['video', 'transcriber', 'prepare', '--light'])).code).toBe(0);
    expect(rt.json()).toMatchObject({ prepared: 'light', downloaded: ['Silero VAD', 'SenseVoice Small'] });
    expect((await localState(rt))?.text).toBeUndefined();
    expect(ran.filter((a) => a[1]?.endsWith('fetch.cjs')).map((a) => a[2])).toEqual(MODELS.slice(0, 2).map((m) => 'https://mirror.example/models/' + m.file));
    expect(modelUrl(rt, MODELS[0]!)).toBe('https://mirror.example/models/silero_vad.onnx');
    expect((await runCli(rt, ['video', 'transcriber', 'prepare'])).code).toBe(0);
    expect(rt.json()).toMatchObject({ prepared: 'full', downloaded: ['Qwen3-ASR 0.6B'] });
    // --light after the full set keeps the full set.
    expect((await runCli(rt, ['video', 'transcriber', 'prepare', '--light'])).code).toBe(0);
    expect(rt.json()).toMatchObject({ prepared: 'full', downloaded: [] });
  });

  it('a download that fails leaves nothing prepared and says to run it again', async () => {
    const { rt } = machine({}, async (argv, r) => { if (argv[1]?.endsWith('fetch.cjs') && argv[2]?.includes('sense-voice')) return 1; return installs(argv, r); });
    const r = await runCli(rt, ['video', 'transcriber', 'prepare']);
    expect(r.code).not.toBe(0);
    expect(r.stderr + JSON.stringify(rt.out)).toMatch(/Downloading SenseVoice Small failed: it broke.*run popost video transcriber prepare again/s);
    expect(await localState(rt)).toBeUndefined();
    expect(await transcriberKind(rt)).toBeUndefined();
  });

  it('status says what is there and which transcriber the commands use; remove deletes it', async () => {
    const { rt } = machine(ENV, installs);
    expect((await runCli(rt, ['video', 'transcriber', 'status'])).code).toBe(0);
    expect(rt.json()).toMatchObject({ ok: true, prepared: false, uses: 'popost.ai', runtime: null, next: expect.stringContaining('popost video transcriber prepare') });
    await runCli(rt, ['video', 'transcriber', 'prepare']);
    expect((await runCli(rt, ['video', 'transcriber', 'status'])).code).toBe(0);
    expect(rt.json()).toMatchObject({ ok: true, prepared: 'full', uses: 'local', runtime: { name: RUNTIME.name, version: RUNTIME.version }, models: [{ present: true }, { present: true }, { present: true }] });
    await rt.fs.rm(DIR + '/models/silero_vad.onnx');
    expect((await runCli(rt, ['video', 'transcriber', 'status'])).code).toBe(2);
    expect(rt.json()).toMatchObject({ ok: false, missing: ['Silero VAD'] });
    expect((await runCli(rt, ['video', 'transcriber', 'remove'])).code).toBe(0);
    expect([await localState(rt), await transcriberKind(rt)]).toEqual([undefined, 'hosted']);
  });

  it('refuses on a host that cannot have one', async () => {
    const rt = createTestRuntime({ homeDir: '/home/u', env: { POPOST_HOME: HOME } });
    const r = await runCli(rt, ['video', 'transcriber', 'prepare']);
    expect(r.code).not.toBe(0);
    expect(r.stderr + JSON.stringify(rt.out)).toContain('The local transcriber cannot be set up here');
  });
});

const probe = await createDiskRuntime();
const ffmpeg = await hasFfmpeg(probe);
await probe.cleanup();

type Described = { chargedCredits: number; speech: boolean; transcribe?: string; leftOut: { part: string; because: string; toAdd?: string }[] };

describe.skipIf(!ffmpeg)('describe with a balance that does not cover popost.ai', () => {
  const made: DiskRuntime[] = [];
  let reference: Uint8Array;
  beforeAll(async () => {
    const rt = await createDiskRuntime();
    made.push(rt);
    await runFfmpegOk(rt, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=0x204060:s=96x96:r=30:d=6', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=6', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', rt.path.join(rt.dir, 'ref.mp4')]);
    reference = await rt.fs.readFile(rt.path.join(rt.dir, 'ref.mp4'));
  }, 120_000);
  afterAll(async () => { for (const rt of made) await rt.cleanup(); });

  const account = async (balance: number, over: Partial<Runtime> = {}) => {
    const platform = fakePlatform({ balance, soundAnalysis: { music: { present: false } } });
    const rt = await createDiskRuntime({ fetchHandler: platform.handler, ...over, env: { ...ENV, ...over.env } });
    made.push(rt);
    await rt.fs.writeFile(rt.path.join(rt.dir, 'ref.mp4'), reference);
    return { rt, platform };
  };
  const paid = (platform: ReturnType<typeof fakePlatform>): string[] => platform.paths().filter((p) => !p.includes('/quote'));

  it('an account that can pay sees the price first, exactly as before', async () => {
    const { rt, platform } = await account(50);
    expect((await runCli(rt, ['video', 'describe', 'ref.mp4', '--out', 'd'])).code).toBe(3);
    expect(rt.json()).toMatchObject({ ok: false, confirm: { credits: 7, items: [{ credits: 1 }, { kind: 'sound-analysis', credits: 6 }] } });
    expect([platform.account.charged, paid(platform)]).toEqual([0, []]);
  }, 120_000);

  it('an account with nothing still gets everything local, and is told what was left out and how to add it', async () => {
    const { rt, platform } = await account(0);
    expect((await runCli(rt, ['video', 'describe', 'ref.mp4', '--out', 'd'])).code).toBe(0);
    const out = rt.json() as Described;
    expect(out).toMatchObject({ ok: true, chargedCredits: 0, speech: false });
    expect(out.transcribe).toBeUndefined();
    const speech = out.leftOut.find((l) => l.part === 'speech'), sound = out.leftOut.find((l) => l.part.startsWith('sound analysis'));
    expect(speech?.because).toContain('does not cover the transcription (it needs 1 credit and the balance is 0)');
    // The ways forward, in this order: credits, the local transcriber, the lines by hand.
    expect(speech?.toAdd).toMatch(/Plans and credits: \S+ .*recommended.*popost video transcriber prepare.*take the lines from the captions or from the user/s);
    expect(sound?.because).toContain('no-credits');
    expect([platform.account.charged, paid(platform)]).toEqual([0, []]);
    expect(await rt.fs.readText(rt.path.join(rt.dir, 'd', 'REFERENCE.md'))).toContain('the balance of the popost.ai account did not cover the transcription');
    expect(await rt.fs.stat(rt.path.join(rt.dir, 'd', 'sound.json'))).not.toBeNull();
  }, 120_000);

  it('a balance that covers the transcription but not the listener too prices the transcription alone', async () => {
    const { rt } = await account(3);
    expect((await runCli(rt, ['video', 'describe', 'ref.mp4', '--out', 'd'])).code).toBe(3);
    expect(rt.json()).toMatchObject({ ok: false, confirm: { credits: 1 } });
  }, 120_000);

  it('the local transcriber hears at no charge, and the result says it did', async () => {
    const real = (await createDiskRuntime()).programs as LocalPrograms;
    const programs: LocalPrograms = {
      ...real,
      run: async (argv, options) => {
        if (!argv[1]?.endsWith('transcribe.cjs')) return real.run(argv, options);
        const { writeFile } = await import('node:fs/promises');
        await writeFile(argv[3] ?? '', JSON.stringify({ language: 'en', words: [{ text: 'hello', start: 0.5, end: 0.9, confidence: 0.9 }, { text: 'there', start: 0.9, end: 1.3, confidence: 0.9 }] }));
        return { code: 0, stdout: new Uint8Array(), stderr: '' };
      },
    };
    const home = await createDiskRuntime();
    made.push(home);
    const { rt, platform } = await account(0, { programs, install, homeDir: home.dir, env: { POPOST_HOME: home.dir } });
    await rt.fs.mkdir(rt.path.join(home.dir, 'transcriber'));
    await rt.fs.writeFile(rt.path.join(home.dir, 'transcriber', 'state.json'), JSON.stringify({ version: 1, runtime: RUNTIME.version, clock: 'c', text: 't' }));
    expect((await runCli(rt, ['video', 'describe', 'ref.mp4', '--out', 'd'])).code).toBe(0);
    const out = rt.json() as Described;
    expect(out).toMatchObject({ ok: true, speech: true, transcribe: 'local', chargedCredits: 0 });
    expect(out.leftOut.find((l) => l.part === 'speech')).toBeUndefined();
    expect(platform.paths().filter((p) => p.includes('/transcriptions'))).toEqual([]);
    // With credits and a local transcriber, only the listener is priced.
    const rich = await account(50, { programs, install, homeDir: home.dir, env: { POPOST_HOME: home.dir } });
    expect((await runCli(rich.rt, ['video', 'describe', 'ref.mp4', '--out', 'd'])).code).toBe(3);
    expect(rich.rt.json()).toMatchObject({ confirm: { credits: 6, items: [{ kind: 'sound-analysis' }] } });
  }, 180_000);
});

describe.skipIf(!ffmpeg)('the final render and speech nobody can pay to measure', () => {
  const made: DiskRuntime[] = [];
  afterAll(async () => { for (const rt of made) await rt.cleanup(); });
  const talking = async (balance: number | undefined) => {
    const platform = fakePlatform({ ...(balance === undefined ? {} : { balance }) });
    const rt = await createDiskRuntime({ env: { ...ENV }, fetchHandler: platform.handler });
    made.push(rt);
    const dir = rt.path.join(rt.dir, 'p');
    await rt.fs.mkdir(rt.path.join(dir, 'assets'));
    const clip = rt.path.join(dir, 'assets', 'talk.mp4');
    await runFfmpegOk(rt, ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=gray:s=64x36:r=10:d=2', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=2', '-shortest', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', clip]);
    await rt.fs.writeFile(clip + '.speech.json', JSON.stringify({ version: 1, mode: 'native', speaker: 'host', text: 'I use it every day.', language: 'en-US', lines: [{ speaker: 'host', text: 'I use it every day.', at: 0.2, to: 1.5 }], videoSha256: sha256(await rt.fs.readFile(clip)) }));
    await rt.fs.writeFile(rt.path.join(dir, 'video.json'), JSON.stringify({ version: 1, canvas: { width: 64, height: 36, fps: 30 }, materials: [{ id: 'talk', kind: 'video', file: 'assets/talk.mp4' }], segments: [{ id: 's1', frames: 30, base: { material: 'talk' } }], tracks: [] }));
    return { rt, dir, platform };
  };

  it('is held back for an account that can pay (and when the balance cannot be read), and only warned for one that cannot', async () => {
    const rich = await talking(100);
    expect(await speechGate(rich.rt, rich.dir)).toMatchObject({ unmeasured: ['assets/talk.mp4'], canMeasure: true, problem: { level: 'error' } });
    const unknown = await talking(undefined);
    expect(await speechGate(unknown.rt, unknown.dir)).toMatchObject({ canMeasure: true, problem: { level: 'error' } });
    const poor = await talking(0);
    const gate = await speechGate(poor.rt, poor.dir);
    expect(gate).toMatchObject({ unmeasured: ['assets/talk.mp4'], timing: 'asked-slots', canMeasure: false, short: { credits: 1, balance: 0 }, problem: { level: 'warning', message: expect.stringContaining('does not cover measuring them (it needs 1 credit and the balance is 0)') } });
    expect(gate.problem?.fix).toMatch(/Plans and credits: \S+ .*popost video transcriber prepare.*popost video speech-check/s);
    expect(poor.platform.account.charged).toBe(0);
  }, 120_000);
});

describe('transcribe.cjs safety checks', () => {
  const TRANSCRIBE = join(__dirname, '..', '..', 'assets', 'video', 'local-transcriber', 'transcribe.cjs');
  let dir = '';
  let home = '';
  let validWav = '';

  const makeWav = (opts: { fmtSize?: number; declaredDataSize?: number; dataBytes?: number; extraChunk?: { id: string; declaredSize: number; actualBytes: number } } = {}): Buffer => {
    const fmtSize = opts.fmtSize ?? 16;
    const dataBytes = opts.dataBytes ?? 1600;
    const declaredDataSize = opts.declaredDataSize ?? dataBytes;
    const fmt = Buffer.alloc(8 + fmtSize);
    fmt.write('fmt ', 0, 'latin1');
    fmt.writeUInt32LE(fmtSize, 4);
    if (fmtSize >= 2) fmt.writeUInt16LE(1, 8);
    if (fmtSize >= 4) fmt.writeUInt16LE(1, 10);
    if (fmtSize >= 8) fmt.writeUInt32LE(16000, 12);
    if (fmtSize >= 12) fmt.writeUInt32LE(32000, 16);
    if (fmtSize >= 14) fmt.writeUInt16LE(2, 20);
    if (fmtSize >= 16) fmt.writeUInt16LE(16, 22);
    const chunks: Buffer[] = [fmt];
    if (opts.extraChunk) {
      const c = Buffer.alloc(8 + opts.extraChunk.actualBytes);
      c.write(opts.extraChunk.id, 0, 'latin1');
      c.writeUInt32LE(opts.extraChunk.declaredSize, 4);
      chunks.push(c);
    }
    const data = Buffer.alloc(8 + dataBytes);
    data.write('data', 0, 'latin1');
    data.writeUInt32LE(declaredDataSize, 4);
    chunks.push(data);
    const body = Buffer.concat(chunks);
    const head = Buffer.alloc(12);
    head.write('RIFF', 0, 'latin1');
    head.writeUInt32LE(4 + body.length, 4);
    head.write('WAVE', 8, 'latin1');
    return Buffer.concat([head, body]);
  };

  const runTranscribe = (wavPath: string, outPath: string, env: Record<string, string | undefined> = {}): Promise<{ code: number; stdout: string; stderr: string }> => {
    const merged: NodeJS.ProcessEnv = { ...process.env, POPOST_TRANSCRIBER_HOME: home };
    delete merged.POPOST_TOOL_THREADS;
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete merged[k];
      else merged[k] = v;
    }
    return new Promise((resolve) => execFile(process.execPath, [TRANSCRIBE, wavPath, outPath, 'en'], { env: merged, timeout: 10_000 }, (error, stdout, stderr) => resolve({ code: error ? Number(error.code ?? 1) : 0, stdout, stderr })));
  };

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'popost-transcribe-'));
    home = join(dir, 'home');
    await mkdir(join(home, 'node_modules', 'sherpa-onnx-node'), { recursive: true });
    await writeFile(join(home, 'package.json'), JSON.stringify({ name: 'fake-transcriber', private: true }));
    await writeFile(join(home, 'state.json'), JSON.stringify({ version: 1, runtime: RUNTIME.version, clock: 'c' }));
    await writeFile(join(home, 'node_modules', 'sherpa-onnx-node', 'index.js'), `
      const fs = require('node:fs');
      const record = (cfg) => {
        if (process.env.FAKE_RECORD_PATH) fs.appendFileSync(process.env.FAKE_RECORD_PATH, JSON.stringify(cfg) + '\\n');
      };
      const parseTs = (raw) => {
        if (!raw) return [0.01, 0.03];
        return JSON.parse(raw).map((v) => v === 'NaN' ? NaN : v === 'Infinity' ? Infinity : v === '-Infinity' ? -Infinity : v);
      };
      class OfflineRecognizer {
        constructor(cfg) { record({ kind: 'recognizer', numThreads: cfg.modelConfig.numThreads }); }
        createStream() { return { samples: new Float32Array(0), acceptWaveform(w) { this.samples = w.samples; } }; }
        decode() {}
        getResult() {
          const tokens = process.env.FAKE_TOKENS_JSON ? JSON.parse(process.env.FAKE_TOKENS_JSON) : ['a', 'b'];
          const timestamps = parseTs(process.env.FAKE_TIMESTAMPS_JSON);
          return { tokens, timestamps };
        }
      }
      class Vad {
        constructor(cfg) { record({ kind: 'vad', numThreads: cfg.numThreads }); this.items = []; this.buf = []; }
        acceptWaveform(s) { this.buf.push(s); }
        flush() {
          const len = this.buf.reduce((n, a) => n + a.length, 0);
          const merged = new Float32Array(len);
          let off = 0;
          for (const a of this.buf) { merged.set(a, off); off += a.length; }
          if (merged.length) this.items.push({ start: 0, samples: merged });
        }
        isEmpty() { return this.items.length === 0; }
        front() { return this.items[0]; }
        pop() { this.items.shift(); }
      }
      module.exports = { OfflineRecognizer, Vad };
    `);
    validWav = join(dir, 'valid.wav');
    await writeFile(validWav, makeWav());
  });

  afterAll(async () => { await rm(dir, { recursive: true, force: true }); });

  it('rejects truncated WAV chunks with clear errors instead of reading out of bounds', async () => {
    const shortFmt = join(dir, 'short-fmt.wav');
    await writeFile(shortFmt, makeWav({ fmtSize: 12, dataBytes: 160 }));
    const r1 = await runTranscribe(shortFmt, join(dir, 'out1.json'));
    expect(r1.code).toBe(1);
    expect(r1.stderr).toContain('truncated fmt chunk');
    expect(r1.stderr).not.toContain('RangeError');

    const shortData = join(dir, 'short-data.wav');
    await writeFile(shortData, makeWav({ declaredDataSize: 3200, dataBytes: 160 }));
    const r2 = await runTranscribe(shortData, join(dir, 'out2.json'));
    expect(r2.code).toBe(1);
    expect(r2.stderr).toContain('WAV file is truncated');

    const shortExtra = join(dir, 'short-extra.wav');
    await writeFile(shortExtra, makeWav({ extraChunk: { id: 'JUNK', declaredSize: 5000, actualBytes: 8 }, dataBytes: 160 }));
    const r3 = await runTranscribe(shortExtra, join(dir, 'out3.json'));
    expect(r3.code).toBe(1);
    expect(r3.stderr).toContain('WAV file is truncated');
  });

  it('validates POPOST_TOOL_THREADS and clamps valid integers to safe bounds', async () => {
    for (const bad of ['Infinity', 'NaN', '0', '-2', '2.5', 'abc']) {
      const r = await runTranscribe(validWav, join(dir, 'bad-threads.json'), { POPOST_TOOL_THREADS: bad });
      expect(r.code).toBe(1);
      expect(r.stderr).toContain('POPOST_TOOL_THREADS must be a positive integer');
    }

    const recDefault = join(dir, 'rec-default.jsonl');
    const rDefault = await runTranscribe(validWav, join(dir, 'out-default.json'), { FAKE_RECORD_PATH: recDefault });
    expect([rDefault.code, rDefault.stderr]).toEqual([0, '']);
    expect(JSON.parse((await readFile(recDefault, 'utf8')).trim().split('\n')[0]!)).toEqual({ kind: 'recognizer', numThreads: 4 });

    const recClamp = join(dir, 'rec-clamp.jsonl');
    const rClamp = await runTranscribe(validWav, join(dir, 'out-clamp.json'), { POPOST_TOOL_THREADS: '1024', FAKE_RECORD_PATH: recClamp });
    expect([rClamp.code, rClamp.stderr]).toEqual([0, '']);
    expect(JSON.parse((await readFile(recClamp, 'utf8')).trim().split('\n')[0]!)).toEqual({ kind: 'recognizer', numThreads: 64 });
  });

  it('filters non-finite timestamps so emitted JSON only contains finite numbers', async () => {
    const outPath = join(dir, 'finite.json');
    const r = await runTranscribe(validWav, outPath, {
      FAKE_TOKENS_JSON: JSON.stringify(['a', 'b', 'c', 'd', 'e']),
      FAKE_TIMESTAMPS_JSON: JSON.stringify([0.01, 'NaN', 'Infinity', '-Infinity', 0.03]),
    });
    expect([r.code, r.stderr]).toEqual([0, '']);
    const parsed = JSON.parse(await readFile(outPath, 'utf8')) as { words: { text: string; start: number; end: number }[] };
    expect(parsed.words.length).toBeGreaterThan(0);
    for (const w of parsed.words) {
      expect(Number.isFinite(w.start)).toBe(true);
      expect(Number.isFinite(w.end)).toBe(true);
    }
    const joined = parsed.words.map((w) => w.text.trim()).join('');
    expect(joined).toBe('ae');
  });

  it('writes out.json atomically and cleans up temp files on failure', async () => {
    const okDir = join(dir, 'atomic-ok');
    await mkdir(okDir);
    const okOut = join(okDir, 'out.json');
    const rOk = await runTranscribe(validWav, okOut);
    expect([rOk.code, rOk.stderr]).toEqual([0, '']);
    expect(await readdir(okDir)).toEqual(['out.json']);

    const failDir = join(dir, 'atomic-fail');
    const outAsDir = join(failDir, 'out.json');
    await mkdir(outAsDir, { recursive: true });
    const rFail = await runTranscribe(validWav, outAsDir);
    expect(rFail.code).toBe(1);
    expect(await readdir(failDir)).toEqual(['out.json']);
  });
});
