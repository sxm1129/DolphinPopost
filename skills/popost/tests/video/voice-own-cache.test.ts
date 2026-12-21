/**
 * Lines spoken by the user's own speaker (POPOST_TTS_CMD) are kept like popost.ai's (voice/index.ts, voice/cache.ts):
 * the same words in the same voice at the same speed are taken from .popost/video-cache/voice/ instead of being spoken
 * again, with the word times the speaker gave; other words, another voice, another command and POPOST_VIDEO_CACHE=off
 * speak again. The speaker is a small Node script that writes a short WAV and counts its calls.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createDiskRuntime, type DiskRuntime } from '../../src/testing/disk';
import { commandSpeaker } from '../../src/video/voice/index';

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
});
