/**
 * Lines spoken by the user's own speaker (POPOST_TTS_CMD) are kept like popost.ai's (voice/index.ts, voice/cache.ts):
 * the same words in the same voice at the same speed are taken from .popost/video-cache/voice/ instead of being spoken
 * again, with the word times the speaker gave; other words, another voice, another command and POPOST_VIDEO_CACHE=off
 * speak again. The speaker is a small Node script that writes a short WAV and counts its calls.
 */
import { symlink } from 'node:fs/promises';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { sha256 } from '../../src/core/util';
import { createDiskRuntime, type DiskRuntime } from '../../src/testing/disk';
import { commandSpeaker } from '../../src/video/voice/index';
import { registerVoice, voiceProfile } from '../../src/video/voice/profile';
import { ffmpegReady } from './read-clips';

describe('the user\'s own speaker keeps the lines it spoke', () => {
  let rt: DiskRuntime;
  let script = '';
  const calls = async (): Promise<number> => (await rt.fs.readText(rt.path.join(rt.dir, 'calls.txt')).catch(() => '')).split('\n').filter(Boolean).length;
  const speak = async (text: string, name: string, opts: { voice?: string; speed?: number } = {}, env: Record<string, string> = {}): Promise<Uint8Array> => {
    const at = { ...rt, env: { ...rt.env, POPOST_TTS_CMD: process.execPath + ' ' + script, ...env } };
    const out = rt.path.join(rt.dir, name + '.wav');
    await commandSpeaker(at)?.speak(text, out, opts);
    return rt.fs.readFile(out);
  };

  beforeAll(async () => {
    rt = await createDiskRuntime();
    script = rt.path.join(rt.dir, 'speaker.mjs');
    await rt.fs.writeFile(script, `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
const [textFile, out, voice, speed] = process.argv.slice(2).filter((a) => a !== '--fast');
const text = readFileSync(textFile, 'utf8');
appendFileSync(${JSON.stringify(rt.path.join(rt.dir, 'calls.txt'))}, text + '|' + voice + '|' + speed + '\\n');
const samples = 1600, data = Buffer.alloc(samples * 2);
for (let i = 0; i < samples; i++) data.writeInt16LE(Math.round(8000 * Math.sin(i / (3 + text.length % 5))), i * 2);
const head = Buffer.alloc(44);
head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16);
head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(16000, 24); head.writeUInt32LE(32000, 28);
head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write('data', 36); head.writeUInt32LE(data.length, 40);
writeFileSync(out, Buffer.concat([head, data]));
writeFileSync(out + '.words.json', JSON.stringify({ words: [{ text, start: 0.01, end: 0.09 }] }));
`);
  });
  afterAll(() => rt.cleanup());

  it('speaks a line once and takes it, with its word times, from the cache after', async () => {
    const first = await speak('Hello there', 'a');
    expect(await calls()).toBe(1);
    await rt.fs.rm(rt.path.join(rt.dir, 'a.wav.words.json'));
    const again = await speak('Hello there', 'b');
    expect(await calls()).toBe(1);
    expect(Buffer.from(again).equals(Buffer.from(first))).toBe(true);
    expect(JSON.parse(await rt.fs.readText(rt.path.join(rt.dir, 'b.wav.words.json')))).toEqual({ words: [{ text: 'Hello there', start: 0.01, end: 0.09 }] });
  });

  it('speaks again for other words, another voice or speed, another command and with the cache off', async () => {
    const before = await calls();
    await speak('Something else', 'c');
    await speak('Hello there', 'd', { voice: 'other' });
    await speak('Hello there', 'e', { speed: 1.1 });
    await speak('Hello there', 'f', {}, { POPOST_TTS_CMD: process.execPath + ' ' + script + ' --fast' });
    await speak('Hello there', 'g', {}, { POPOST_VIDEO_CACHE: 'off' });
    expect(await calls()).toBe(before + 5);
  });

  it('[Batch7] resolves MAAS_TTS_REF_AUDIO via rt.cwd, memoizes SHA-256 by (resolved,size,mtimeMs), and skips non-files or oversized files', async () => {
    const refDir = rt.path.join(rt.dir, 'ref-dir');
    await rt.fs.mkdir(refDir);
    const refFile = rt.path.join(refDir, 'ref.wav');
    await rt.fs.writeFile(refFile, new Uint8Array([1, 2, 3, 4]));

    let refReads = 0;
    let fakeOversize = false;
    const origReadFile = rt.fs.readFile.bind(rt.fs);
    const origStat = rt.fs.stat.bind(rt.fs);
    const wrappedFs: DiskRuntime['fs'] = {
      ...rt.fs,
      stat: async (p) => {
        const st = await origStat(p);
        if (fakeOversize && st && rt.path.resolve(p) === refFile) {
          return { ...st, size: 100 * 1024 * 1024 + 1 };
        }
        return st;
      },
      readFile: async (p) => {
        if (rt.path.resolve(p) === refFile) refReads += 1;
        return origReadFile(p);
      },
    };
    const speakWrapped = async (text: string, name: string, refAudio: string, cwd = rt.dir) => {
      const at = {
        ...rt,
        cwd,
        fs: wrappedFs,
        env: { ...rt.env, POPOST_TTS_CMD: process.execPath + ' ' + script, MAAS_TTS_REF_AUDIO: refAudio },
      };
      const out = rt.path.join(rt.dir, name + '.wav');
      await commandSpeaker(at)?.speak(text, out);
    };

    const before = await calls();
    // Same relative ref audio across two different narration lines reads disk only once
    await speakWrapped('Line one', 'ref-1', 'ref-dir/ref.wav');
    await speakWrapped('Line two', 'ref-2', './ref-dir/ref.wav');
    expect(refReads).toBe(1);
    expect(await calls()).toBe(before + 2);

    // Changing file size invalidates memoized hash and re-reads once
    await rt.fs.writeFile(refFile, new Uint8Array([1, 2, 3, 4, 5, 6]));
    await speakWrapped('Line one', 'ref-3', 'ref.wav', refDir);
    expect(refReads).toBe(2);
    expect(await calls()).toBe(before + 3);

    // Directory path is ignored without calling readFile
    await speakWrapped('Line dir', 'ref-4', refDir);
    expect(refReads).toBe(2);

    // Oversized file skips readFile completely
    fakeOversize = true;
    await speakWrapped('Line huge', 'ref-5', refFile);
    expect(refReads).toBe(2);
  });

  it('[Batch6d] removes stale .words.json on cache hit without words and on cache miss, and keys cache by output extension', async () => {
    // Speaker that emits no .words.json sidecar
    const noWordsScript = rt.path.join(rt.dir, 'speaker-nowords.mjs');
    const noWordsLog = rt.path.join(rt.dir, 'nowords-calls.txt');
    await rt.fs.writeFile(noWordsScript, `import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';
import { extname } from 'node:path';
const [textFile, out] = process.argv.slice(2);
const text = readFileSync(textFile, 'utf8');
appendFileSync(${JSON.stringify(noWordsLog)}, text + '|' + extname(out) + '\\n');
writeFileSync(out, 'audio:' + extname(out).toLowerCase() + ':' + text);
`);
    const noWordsCalls = async () => (await rt.fs.readText(noWordsLog).catch(() => '')).split('\n').filter(Boolean);
    const speakNoWords = async (text: string, outName: string) => {
      const at = { ...rt, env: { ...rt.env, POPOST_TTS_CMD: process.execPath + ' ' + noWordsScript } };
      await commandSpeaker(at)?.speak(text, rt.path.join(rt.dir, outName));
    };

    // Seed stale sidecar before cache miss: speaker writes no words, so stale sidecar must be deleted and not cached.
    const outWav = rt.path.join(rt.dir, 'stale-test.wav');
    await rt.fs.writeFile(outWav + '.words.json', JSON.stringify({ words: [{ text: 'STALE', start: 0, end: 1 }] }));
    await speakNoWords('Fresh no words', 'stale-test.wav');
    expect(await rt.fs.stat(outWav + '.words.json')).toBeNull();
    expect(await noWordsCalls()).toEqual(['Fresh no words|.wav']);

    // Seed stale sidecar before cache hit (same .wav extension): stale sidecar must be removed.
    await rt.fs.writeFile(outWav + '.words.json', JSON.stringify({ words: [{ text: 'STALE-HIT', start: 0, end: 2 }] }));
    await speakNoWords('Fresh no words', 'stale-test.wav');
    expect(await rt.fs.stat(outWav + '.words.json')).toBeNull();
    expect(await noWordsCalls()).toEqual(['Fresh no words|.wav']);

    // Different output extension (.mp3) must NOT hit the .wav cache entry; .MP3 shares the .mp3 entry.
    await speakNoWords('Fresh no words', 'stale-test.mp3');
    expect(await rt.fs.readText(rt.path.join(rt.dir, 'stale-test.mp3'))).toBe('audio:.mp3:Fresh no words');
    expect(await noWordsCalls()).toEqual(['Fresh no words|.wav', 'Fresh no words|.mp3']);

    await speakNoWords('Fresh no words', 'stale-test-upper.MP3');
    expect(await rt.fs.readText(rt.path.join(rt.dir, 'stale-test-upper.MP3'))).toBe('audio:.mp3:Fresh no words');
    expect(await noWordsCalls()).toEqual(['Fresh no words|.wav', 'Fresh no words|.mp3']);
  });
});

const hasFfmpeg = await ffmpegReady();

describe('voice profile containment and directory creation', () => {
  it('[Batch6d] allows valid ..-prefixed voice reference inside project and rejects traversal, absolute paths, and escaping symlinks', async () => {
    const rt = await createDiskRuntime();
    try {
      const proj = rt.path.join(rt.dir, 'proj');
      const outside = rt.path.join(rt.dir, 'outside');
      await rt.fs.mkdir(proj);
      await rt.fs.mkdir(outside);

      // Valid ..voice.wav inside project root is allowed
      const dotdotBytes = new Uint8Array([10, 20, 30, 40]);
      await rt.fs.writeFile(rt.path.join(proj, '..voice.wav'), dotdotBytes);
      await rt.fs.writeFile(
        rt.path.join(proj, 'voices.json'),
        JSON.stringify({ version: 1, speakers: [{ id: 's1', reference: '..voice.wav', sha256: sha256(dotdotBytes), mode: 'audio-first' }] }),
      );
      expect(await voiceProfile(rt, proj, 's1')).toMatchObject({ id: 's1', reference: '..voice.wav' });

      // Relative traversal outside project is rejected
      await rt.fs.writeFile(rt.path.join(outside, 'secret.wav'), dotdotBytes);
      await rt.fs.writeFile(
        rt.path.join(proj, 'voices.json'),
        JSON.stringify({ version: 1, speakers: [{ id: 's1', reference: '../outside/secret.wav', sha256: sha256(dotdotBytes), mode: 'audio-first' }] }),
      );
      await expect(voiceProfile(rt, proj, 's1')).rejects.toThrow('Voice reference must be inside the project.');

      // Absolute path is rejected
      await rt.fs.writeFile(
        rt.path.join(proj, 'voices.json'),
        JSON.stringify({ version: 1, speakers: [{ id: 's1', reference: rt.path.join(outside, 'secret.wav'), sha256: sha256(dotdotBytes), mode: 'audio-first' }] }),
      );
      await expect(voiceProfile(rt, proj, 's1')).rejects.toThrow('Voice reference must be inside the project.');

      // Symlink inside project pointing outside is rejected via realpath containment
      await symlink(rt.path.join(outside, 'secret.wav'), rt.path.join(proj, 'escape.wav'));
      await rt.fs.writeFile(
        rt.path.join(proj, 'voices.json'),
        JSON.stringify({ version: 1, speakers: [{ id: 's1', reference: 'escape.wav', sha256: sha256(dotdotBytes), mode: 'audio-first' }] }),
      );
      await expect(voiceProfile(rt, proj, 's1')).rejects.toThrow('Voice reference must be inside the project.');
    } finally {
      await rt.cleanup();
    }
  });

  it.skipIf(!hasFfmpeg)('[Batch6d] registerVoice calls mkdir(dirname(dest)) before writing the normalized WAV', async () => {
    const rt = await createDiskRuntime();
    try {
      const sampleWav = rt.path.join(rt.dir, 'sample.wav');
      const samples = 1600, data = Buffer.alloc(samples * 2);
      const head = Buffer.alloc(44);
      head.write('RIFF', 0); head.writeUInt32LE(36 + data.length, 4); head.write('WAVEfmt ', 8); head.writeUInt32LE(16, 16);
      head.writeUInt16LE(1, 20); head.writeUInt16LE(1, 22); head.writeUInt32LE(16000, 24); head.writeUInt32LE(32000, 28);
      head.writeUInt16LE(2, 32); head.writeUInt16LE(16, 34); head.write('data', 36); head.writeUInt32LE(data.length, 40);
      await rt.fs.writeFile(sampleWav, Buffer.concat([head, data]));

      const proj = rt.path.join(rt.dir, 'new-proj');
      const expectedDir = rt.path.join(proj, 'assets', 'voices');
      const expectedDest = rt.path.join(expectedDir, 'hero.wav');
      const events: string[] = [];
      const wrappedFs: DiskRuntime['fs'] = {
        ...rt.fs,
        mkdir: async (p) => {
          events.push('mkdir:' + rt.path.resolve(p));
          return rt.fs.mkdir(p);
        },
        writeFile: async (p, bytes, opts) => {
          events.push('write:' + rt.path.resolve(p));
          return rt.fs.writeFile(p, bytes, opts);
        },
      };
      const profile = await registerVoice({ ...rt, fs: wrappedFs }, proj, 'hero', sampleWav, 'audio-first');
      expect(profile.reference).toBe('assets/voices/hero.wav');
      const mkdirIdx = events.indexOf('mkdir:' + rt.path.resolve(expectedDir));
      const writeIdx = events.indexOf('write:' + rt.path.resolve(expectedDest));
      expect(mkdirIdx).toBeGreaterThanOrEqual(0);
      expect(writeIdx).toBeGreaterThan(mkdirIdx);
    } finally {
      await rt.cleanup();
    }
  });
});
