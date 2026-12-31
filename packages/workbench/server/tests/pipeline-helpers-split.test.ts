import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ConfigStore } from '../config.ts';
import * as pipeline from '../pipeline.ts';
import * as analysisReader from '../pipeline-analysis-reader.ts';
import * as pipelineEnv from '../pipeline-env.ts';
import * as mediaProbe from '../pipeline-media-probe.ts';
import * as pipelineProc from '../pipeline-proc.ts';

const dirs: string[] = [];
function makeTempDir(prefix = 'wb-pipe-split-'): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  while (dirs.length) {
    const d = dirs.pop();
    if (d) rmSync(d, { recursive: true, force: true });
  }
});

describe('pipeline helper split parity & real-path seams', () => {
  it('re-exports identical helper references from pipeline.ts', () => {
    expect(pipeline.defaultChildRunner).toBe(pipelineProc.defaultChildRunner);
    expect(pipeline.killActivePipelineProcessesSync).toBe(pipelineProc.killActivePipelineProcessesSync);
    expect(pipeline.parseTimelineMd).toBe(analysisReader.parseTimelineMd);
    expect(pipeline.readStructuredAnalysis).toBe(analysisReader.readStructuredAnalysis);
    expect(pipeline.sourceEditFps).toBe(mediaProbe.sourceEditFps);
    expect(pipeline.probeMediaInfo).toBe(mediaProbe.probeMediaInfo);
    expect(pipeline.probeMediaDuration).toBe(mediaProbe.probeMediaDuration);
    expect(pipeline.readSafeMarkerFile).toBe(mediaProbe.readSafeMarkerFile);
    expect(pipeline.parseAnchorKeyFile).toBe(mediaProbe.parseAnchorKeyFile);
    expect(pipeline.buildToolEnv).toBe(pipelineEnv.buildToolEnv);
  });

  it('spawns, redacts secrets, and rejects aborted signals in pipeline-proc', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(pipelineProc.defaultChildRunner(process.execPath, ['-e', '0'], { signal: ac.signal })).rejects.toMatchObject({
      name: 'AbortError',
    });

    const secret = 'sk-test-super-secret-value-123';
    const res = await pipelineProc.defaultChildRunner(
      process.execPath,
      ['-e', `process.stdout.write("tok=${secret}"); process.stderr.write("err=${secret}\\n");`],
      { redact: secret },
    );
    expect(res.code).toBe(0);
    expect(res.stdout).not.toContain(secret);
    expect(res.stderr).not.toContain(secret);
    expect(pipelineProc.killActivePipelineProcessesSync()).toBe(0);
  });

  it('reads structured analysis artifacts and transcript language from disk', () => {
    const workDir = makeTempDir();
    mkdirSync(join(workDir, 'ref'), { recursive: true });
    mkdirSync(join(workDir, 'template'), { recursive: true });
    writeFileSync(join(workDir, 'ref/transcript.json'), JSON.stringify({ language: 'zh-CN' }), 'utf8');
    writeFileSync(
      join(workDir, 'ref/timeline.md'),
      '#1 0-3\n0 0-3 on camera "你好\\\\世界"\n#2 3-6\n1 3-6 spoken only "Hello world"\n',
      'utf8',
    );
    writeFileSync(
      join(workDir, 'template/template.json'),
      JSON.stringify({ canvas: { width: 1080, height: 1920, fps: 30 }, frames: 180, shots: [{ frames: 90 }, { frames: 90 }] }),
      'utf8',
    );
    writeFileSync(
      join(workDir, 'template/slots.json'),
      JSON.stringify({ captions: { capacity: { cjk: 10, latin: 20 } } }),
      'utf8',
    );

    expect(analysisReader.readTranscriptLanguage(workDir)).toBe('zh-CN');
    const parsed = analysisReader.readStructuredAnalysis(workDir);
    expect(parsed.shotCount).toBe(2);
    expect(parsed.fps).toBe(30);
    expect(parsed.durationSec).toBe(6);
    expect(parsed.beats).toHaveLength(2);
    expect(parsed.beats[0]?.originalText).toBe('你好\\\\世界');
    expect(parsed.beats[0]?.maxChars).toBe(10);
    expect(parsed.beats[1]?.shown).toBe(false);
    expect(parsed.beats[1]?.maxChars).toBe(20);
  });

  it('validates safe markers, anchor keys, image magic bytes, and fps normalization in pipeline-media-probe', async () => {
    const dir = makeTempDir();
    const regular = join(dir, 'marker.txt');
    writeFileSync(regular, 'ok-value', 'utf8');
    expect(mediaProbe.readSafeMarkerFile(regular)).toEqual({ exists: true, error: false, content: 'ok-value' });
    expect(mediaProbe.readSafeMarkerFile(join(dir, 'missing.txt'))).toEqual({ exists: false });

    if (process.platform !== 'win32') {
      const link = join(dir, 'link.txt');
      symlinkSync(regular, link);
      expect(mediaProbe.readSafeMarkerFile(link)).toEqual({ exists: true, error: true });
    }

    const png = join(dir, 'a.png');
    const jpg = join(dir, 'b.jpg');
    const webp = join(dir, 'c.webp');
    const unknown = join(dir, 'd.bin');
    writeFileSync(png, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0]));
    writeFileSync(jpg, Buffer.from([0xff, 0xd8, 0xff, 0xe0]));
    writeFileSync(webp, Buffer.concat([Buffer.from('RIFF'), Buffer.alloc(4), Buffer.from('WEBP')]));
    writeFileSync(unknown, Buffer.from('nope'));
    expect(mediaProbe.detectImageFormat(png)).toBe('png');
    expect(mediaProbe.detectImageFormat(jpg)).toBe('jpeg');
    expect(mediaProbe.detectImageFormat(webp)).toBe('webp');
    expect(mediaProbe.detectImageFormat(unknown)).toBe('unknown');

    expect(mediaProbe.sourceEditFps(59.94)).toBe(30);
    expect(mediaProbe.parseAnchorKeyFile('legacy-key')).toEqual({ key: 'legacy-key' });
    expect(mediaProbe.parseAnchorKeyFile(JSON.stringify({ key: 'k1', strategy: 'faithful_bg', aspect: '9:16' }))).toEqual({
      key: 'k1',
      strategy: 'faithful_bg',
      aspect: '9:16',
    });

    const dur = await mediaProbe.probeMediaDuration('/tmp/fake.mp4', async () => ({
      code: 1,
      stdout: '',
      stderr: 'Duration: 00:00:12.50, bitrate: 1000 kb/s\nStream #0:0: Video: h264, 1080x1920, 30 fps, 30 tbr\nStream #0:1: Audio: aac',
    }));
    expect(dur).toBe(12.5);
  });

  it('builds tool env, cleans stale artifacts, finds outputs, and validates templates in pipeline-env', () => {
    const workDir = makeTempDir();
    const homeDir = makeTempDir('wb-home-');
    const store = new ConfigStore({ workbenchHome: homeDir });
    const resolved = store.getResolved();
    const env = pipelineEnv.buildToolEnv(resolved, resolved.defaults, null, '  ', workDir);
    expect(env.POPOST_API_KEY).toBe('');
    expect(env.POPOST_VIDEO_CACHE).toBe('off');
    expect(env.POPOST_HOME).toBe(join(workDir, '.popost-home'));
    expect(env.MAAS_TTS_REF_TEXT).toBeUndefined();

    const assetsDir = join(workDir, 'project/assets');
    mkdirSync(assetsDir, { recursive: true });
    writeFileSync(join(workDir, 'project/voice-asked.json'), '{}', 'utf8');
    writeFileSync(join(assetsDir, 'voice.wav'), 'wav', 'utf8');
    expect(pipelineEnv.findProducedNarrationFile(workDir)).toEqual({
      relPath: 'project/assets/voice.wav',
      filename: 'voice.wav',
      mime: 'audio/wav',
    });
    expect(pipelineEnv.cleanupVoiceArtifactsForNativeHost(workDir)).toBe(2);

    const active = join(workDir, 'generated/a.mp4');
    mkdirSync(join(workDir, 'generated'), { recursive: true });
    writeFileSync(`${active}.speech.json`, '{}', 'utf8');
    writeFileSync(join(workDir, 'generated/b.mp4.speech.json'), '{}', 'utf8');
    expect(pipelineEnv.cleanupNonActiveSpeechSidecars(join(workDir, 'generated'), active)).toBe(1);
    expect(pipelineEnv.cleanupStaleSpeechSidecars(join(workDir, 'generated'))).toBe(1);

    mkdirSync(join(workDir, 'review'), { recursive: true });
    writeFileSync(join(workDir, 'review/alt.png'), 'img', 'utf8');
    expect(pipelineEnv.findReviewSheetRelPath(workDir, 'review', JSON.stringify({ sheets: [{ file: 'review/alt.png' }] }))).toBe(
      'review/alt.png',
    );

    mkdirSync(join(workDir, 'template'), { recursive: true });
    writeFileSync(
      join(workDir, 'template/template.json'),
      JSON.stringify({ shots: [{ frames: 90 }], captions: { beats: [{ index: 0, text: 'hi' }] } }),
      'utf8',
    );
    expect(() =>
      pipelineEnv.validateTemplateForPlan(
        {
          shotCount: 2,
          referenceDurationSec: 3,
          aspectRatio: '9:16',
          beats: [{ index: 0, startSec: 0, endSec: 3, originalText: 'hi', newText: 'hi' }],
          shots: [],
          voice: { mode: 'clone' },
        } as unknown as Parameters<typeof pipelineEnv.validateTemplateForPlan>[0],
        workDir,
      ),
    ).toThrow(/计划分镜数量/);
  });
});
