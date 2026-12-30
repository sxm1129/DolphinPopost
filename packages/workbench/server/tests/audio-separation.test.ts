import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRecipeForPreset } from '../../shared/recipe.ts';
import type { JobRecord } from '../../shared/types.ts';
import { detectTools } from '../config.ts';
import {
  AUDIO_FFMPEG_TIMEOUT_MS,
  AUDIO_PROBE_TIMEOUT_MS,
  AUDIO_SEPARATION_TIMEOUT_MS,
  mixNarrationWithBgm,
  probeMediaSummary,
  resolveEffectiveAudioMix,
  separateSourceAudio,
} from '../audio-separation.ts';
import { evaluateLipSyncRoutes, supportsReferenceAudiosFromProfile } from '../lip-sync-policy.ts';
import { defaultChildRunner } from '../pipeline.ts';
import { checkEditInputs } from '../source-edit.ts';

const tools = detectTools(join(import.meta.dirname, '../../../..'));
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function makeJob(workDir: string, recipe = createRecipeForPreset('overseas_dub')): JobRecord {
  return {
    id: 'j-audio',
    title: 'audio test',
    status: 'draft',
    stage: 'upload',
    autoRun: false,
    topic: '',
    trimStartSec: 0,
    trimEndSec: 5,
    refVideoDurationSec: 5,
    anchorStrategy: 'source_edit',
    editTarget: 'person',
    voiceMode: 'clone_narration',
    refAudioText: '',
    models: { llm: '', image: '', video: '', videoResolution: '720P', tts: '' },
    plan: null,
    recipe,
    estimate: null,
    result: null,
    errorMessage: null,
    workDir,
    createdAt: '',
    updatedAt: '',
    assets: [
      { id: 'face-1', jobId: 'j-audio', role: 'person_image', filename: 'a.png', relPath: 'inputs/a.png', mime: 'image/png', sizeBytes: 10, url: '', createdAt: '' },
    ],
  };
}

describe('S06/S07 audio separation, lossless dual-track mix & lip-sync routing', () => {
  it('resolves Tier 1 / Tier 2 / Tier 3 engines cleanly and falls back honestly', () => {
    const workDir = mkdtempSync(join(tmpdir(), 'wb-aud-plan-'));
    dirs.push(workDir);
    const recipe = createRecipeForPreset('overseas_dub');
    const job = makeJob(workDir, recipe);

    expect(resolveEffectiveAudioMix(recipe, job, { audioPython: '/venv/bin/python', audioSepCmd: null }).engine).toBe('local_demucs');
    expect(resolveEffectiveAudioMix(recipe, job, { audioPython: null, audioSepCmd: 'my-sep' }).engine).toBe('custom_cmd');
    const fb = resolveEffectiveAudioMix(recipe, job, { audioPython: null, audioSepCmd: null });
    expect(fb.engine).toBe('ffmpeg_duck');
    expect(fb.fallbackReason).toContain('FFmpeg');

    const withStaleBgm = {
      ...recipe,
      audioMix: { ...recipe.audioMix, mode: 'replace_voice_keep_bgm' as const, customBgmAssetId: 'bgm-1' },
    };
    const jobWithBgm: JobRecord = {
      ...job,
      assets: [
        ...(job.assets ?? []),
        { id: 'bgm-1', jobId: 'j-audio', role: 'bgm_audio', filename: 'b.wav', relPath: 'inputs/b.wav', mime: 'audio/wav', sizeBytes: 100, url: '', createdAt: '' },
      ],
    };
    expect(resolveEffectiveAudioMix(withStaleBgm, jobWithBgm, { audioPython: null, audioSepCmd: null }).customBgmPath).toBeUndefined();

    // Missing/deleted customBgmAssetId on full_narration_replace must NOT fall through to original audio separation.
    const missingFullBgm = {
      ...recipe,
      audioMix: { ...recipe.audioMix, mode: 'full_narration_replace' as const, customBgmAssetId: 'bgm-deleted' },
    };
    expect(resolveEffectiveAudioMix(missingFullBgm, job, { audioPython: '/venv/bin/python', audioSepCmd: null })).toMatchObject({
      enabled: false,
      engine: 'off',
    });

    recipe.audioMix.mode = 'keep_original';
    expect(resolveEffectiveAudioMix(recipe, job, { audioPython: null, audioSepCmd: null }).enabled).toBe(false);
  });

  it('allows clone_narration on source_edit only when audioMix.mode !== keep_original', () => {
    const workDir = mkdtempSync(join(tmpdir(), 'wb-aud-gate-'));
    dirs.push(workDir);
    const dubRecipe = createRecipeForPreset('overseas_dub');
    expect(() => checkEditInputs(makeJob(workDir, dubRecipe), 5)).not.toThrow();

    const keepRecipe = createRecipeForPreset('portrait_swap');
    expect(() => checkEditInputs(makeJob(workDir, keepRecipe), 5)).toThrow(/关闭克隆旁白/);
  });

  it('evaluates 3-way lip-sync routing and gateway reference_audios capability', () => {
    expect(
      supportsReferenceAudiosFromProfile({
        media_limits: { max_audios: 1 },
        scenarios: [{ required_fields: ['reference_videos'], optional_fields: ['reference_audios'] }],
      }),
    ).toBe(true);
    expect(
      supportsReferenceAudiosFromProfile({
        media_limits: { max_audios: 0 },
        scenarios: [{ required_fields: ['reference_videos', 'reference_audios'] }],
      }),
    ).toBe(false);
    expect(
      supportsReferenceAudiosFromProfile({
        scenarios: [{ required_fields: ['reference_videos'], forbidden_fields: ['reference_audios'] }],
      }),
    ).toBe(false);
    // Separate scenarios accepting video-only and audio-only must NOT qualify.
    expect(
      supportsReferenceAudiosFromProfile({
        scenarios: [
          { required_fields: ['reference_videos'], forbidden_fields: ['reference_audios'] },
          { required_fields: ['reference_audios'], forbidden_fields: ['reference_videos'] },
        ],
      }),
    ).toBe(false);

    const routes = evaluateLipSyncRoutes({
      shots: [{ speakingOnCamera: false }, { speakingOnCamera: true }],
      lipSyncMode: 'auto',
      supportsReferenceAudios: false,
    });
    expect(routes[0]!.decision).toBe('direct_voiceover');
    expect(routes[1]!.decision).toBe('prompt_user_choice');

    const supported = evaluateLipSyncRoutes({
      shots: [{ speakingOnCamera: true }],
      lipSyncMode: 'auto',
      supportsReferenceAudios: true,
    });
    expect(supported[0]!.decision).toBe('audio_driven_edit');
  });

  it.runIf(tools.ffmpegAvailable)('separates stereo audio via FFmpeg fallback and performs lossless -c:v copy dual-track mix', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'wb-aud-fx-'));
    dirs.push(workDir);
    mkdirSync(join(workDir, 'inputs'), { recursive: true });
    const srcMp4 = join(workDir, 'inputs/ref-clip.mp4');
    const voiceWav = join(workDir, 'inputs/voice.wav');
    const outMp4 = join(workDir, 'out.mp4');

    execFileSync(tools.ffmpegBin, [
      '-y', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=navy:s=320x180:r=25:d=2',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=2',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2',
      srcMp4,
    ]);
    execFileSync(tools.ffmpegBin, [
      '-y', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=2',
      '-ar', '48000', '-ac', '2',
      voiceWav,
    ]);

    const sep = await separateSourceAudio({
      inputClipAbs: srcMp4,
      workDir,
      plan: { enabled: true, engine: 'ffmpeg_duck', bgmGainDb: -12 },
      tools,
      runner: defaultChildRunner,
      options: { cwd: workDir },
    });
    expect(sep.ok).toBe(true);
    expect(sep.bgmPath && existsSync(sep.bgmPath)).toBe(true);

    // A no-op or missing adapter must not claim the pre-existing FFmpeg bed.
    for (const audioSepCmd of ['missing-popost-separator', 'true']) {
      const retry = await separateSourceAudio({
        inputClipAbs: srcMp4, workDir, plan: { enabled: true, engine: 'custom_cmd', bgmGainDb: -12 },
        tools: { ...tools, audioSepCmd }, runner: defaultChildRunner, options: { cwd: workDir },
      });
      expect(retry).toMatchObject({ ok: true, engine: 'ffmpeg_duck' });
    }
    const mixed = await mixNarrationWithBgm({
      videoAbs: srcMp4,
      voiceAbs: voiceWav,
      bgmAbs: sep.bgmPath!,
      outAbs: outMp4,
      bgmGainDb: -10,
      ffmpegBin: tools.ffmpegBin,
      runner: defaultChildRunner,
      options: { cwd: workDir },
    });
    expect(mixed.ok).toBe(true);
    expect(mixed.duckApplied).toBe(true);
    expect(existsSync(outMp4)).toBe(true);
    expect(statSync(outMp4).size).toBeGreaterThan(1000);

    // Real missing voice path fails cleanly without crashing.
    const missingVoice = await mixNarrationWithBgm({
      videoAbs: srcMp4,
      voiceAbs: join(workDir, 'does-not-exist.wav'),
      bgmAbs: sep.bgmPath!,
      outAbs: join(workDir, 'missing.mp4'),
      bgmGainDb: -10,
      ffmpegBin: tools.ffmpegBin,
      runner: defaultChildRunner,
      options: { cwd: workDir },
    });
    expect(missingVoice.ok).toBe(false);

    // Short voice (1.5s) on longer video (4.0s) must preserve full video duration via apad.
    const longMp4 = join(workDir, 'inputs/long.mp4');
    const shortVoice = join(workDir, 'inputs/short-voice.wav');
    const paddedOut = join(workDir, 'padded.mp4');
    execFileSync(tools.ffmpegBin, [
      '-y', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'color=c=navy:s=320x180:r=25:d=4',
      '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=4',
      '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ac', '2',
      longMp4,
    ]);
    execFileSync(tools.ffmpegBin, [
      '-y', '-loglevel', 'error',
      '-f', 'lavfi', '-i', 'sine=frequency=880:sample_rate=48000:duration=1.5',
      '-ar', '48000', '-ac', '2',
      shortVoice,
    ]);
    const padded = await mixNarrationWithBgm({
      videoAbs: longMp4,
      voiceAbs: shortVoice,
      bgmAbs: sep.bgmPath!,
      outAbs: paddedOut,
      bgmGainDb: -10,
      ffmpegBin: tools.ffmpegBin,
      runner: defaultChildRunner,
      options: { cwd: workDir },
    });
    expect(padded.ok).toBe(true);
    const ffprobeBin = tools.ffmpegBin === 'ffmpeg' ? 'ffprobe' : tools.ffmpegBin.replace(/ffmpeg(\.exe)?$/i, 'ffprobe$1');
    const dur = Number(
      execFileSync(ffprobeBin, ['-v', 'error', '-show_entries', 'format=duration', '-of', 'default=nw=1:nk=1', paddedOut], {
        encoding: 'utf8',
      }).trim(),
    );
    expect(dur).toBeGreaterThanOrEqual(3.9);
  }, 25_000);

  it('[Batch 1 regression] probeMediaSummary parses ffmpeg -i output regardless of binary suffix', async () => {
    let seenBin = '';
    const summary = await probeMediaSummary(
      '/tmp/video.mp4',
      '/opt/bin/ffmpeg-custom-7.1',
      async (cmd, args) => {
        seenBin = cmd;
        expect(args).toEqual(['-hide_banner', '-i', '/tmp/video.mp4']);
        return {
          code: 1,
          stdout: '',
          stderr: [
            "Input #0, mov,mp4,m4a,3gp,3g2,mj2, from '/tmp/video.mp4':",
            '  Duration: 00:00:12.50, start: 0.000000, bitrate: 1200 kb/s',
            '  Stream #0:0(und): Video: h264, yuv420p, 1080x1920, 29.97 fps, 30 tbr',
            '  Stream #0:1(und): Audio: aac, 48000 Hz, stereo',
          ].join('\n'),
        };
      },
      { cwd: '/tmp' },
    );
    expect(seenBin).toBe('/opt/bin/ffmpeg-custom-7.1');
    expect(summary).toEqual({ ok: true, hasAudio: true, durationSec: 12.5, fps: 29.97 });
  });

  it('[Batch6c] bounds audio separation, mux, and probe subprocesses with AbortSignal.timeout + caller signal and cleans up temp files', async () => {
    const workDir = mkdtempSync(join(tmpdir(), 'wb-aud-timeout-'));
    dirs.push(workDir);
    mkdirSync(join(workDir, 'inputs'), { recursive: true });
    const srcMp4 = join(workDir, 'inputs/ref-clip.mp4');
    const voiceWav = join(workDir, 'inputs/voice.wav');
    const bgmWav = join(workDir, 'inputs/bgm.wav');
    const outMp4 = join(workDir, 'out.mp4');
    writeFileSync(srcMp4, 'video');
    writeFileSync(voiceWav, 'voice');
    writeFileSync(bgmWav, 'bgm');

    const origTimeout = AbortSignal.timeout;
    const timeoutArgs: number[] = [];
    const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms: number) => {
      timeoutArgs.push(ms);
      return origTimeout(ms === AUDIO_PROBE_TIMEOUT_MS ? 5000 : 40);
    });

    try {
      const callerAc = new AbortController();
      // 1) custom_cmd hangs -> times out cleanly, removes partial stems, falls back to ffmpeg_duck
      const seenSignals: Array<AbortSignal | undefined> = [];
      let callCount = 0;
      const sepFallback = await separateSourceAudio({
        inputClipAbs: srcMp4,
        workDir,
        plan: { enabled: true, engine: 'custom_cmd', bgmGainDb: -12 },
        tools: { ...tools, audioSepCmd: 'hung-sep' },
        options: { cwd: workDir, signal: callerAc.signal },
        runner: async (cmd, args, opts) => {
          seenSignals.push(opts?.signal);
          callCount += 1;
          // Probe
          if (args.includes('-hide_banner')) {
            return {
              code: 1,
              stdout: '',
              stderr: "Input #0, mov, from 'x':\n  Stream #0:0: Audio: aac, 48000 Hz, stereo\n",
            };
          }
          // Tier 2 custom_cmd hangs until bounded timeout aborts it
          if (cmd === 'hung-sep') {
            writeFileSync(join(workDir, 'inputs/bgm.wav'), 'partial-stale');
            writeFileSync(join(workDir, 'inputs/vocals.wav'), 'partial-stale');
            return await new Promise<never>((_, reject) => {
              opts?.signal?.addEventListener(
                'abort',
                () => reject(Object.assign(new Error('Task cancelled'), { name: 'AbortError' })),
                { once: true },
              );
            });
          }
          // FFmpeg fallback succeeds
          const tmpOut = args[args.length - 1]!;
          writeFileSync(tmpOut, Buffer.alloc(128, 1));
          return { code: 0, stdout: '', stderr: '' };
        },
      });
      expect(callCount).toBe(3);
      expect(timeoutArgs).toEqual([AUDIO_PROBE_TIMEOUT_MS, AUDIO_SEPARATION_TIMEOUT_MS, AUDIO_FFMPEG_TIMEOUT_MS]);
      expect(seenSignals.every((s) => s instanceof AbortSignal && s !== callerAc.signal)).toBe(true);
      expect(sepFallback.ok).toBe(true);
      expect(sepFallback.engine).toBe('ffmpeg_duck');
      expect(sepFallback.fallbackReason).toContain('超时');
      expect(existsSync(join(workDir, 'inputs/vocals.wav'))).toBe(false);

      // 2) mixNarrationWithBgm hangs -> bounded timeout fires, cleans up .mix-*.mp4, returns ok:false
      timeoutArgs.length = 0;
      const mixed = await mixNarrationWithBgm({
        videoAbs: srcMp4,
        voiceAbs: voiceWav,
        bgmAbs: bgmWav,
        outAbs: outMp4,
        bgmGainDb: -10,
        ffmpegBin: tools.ffmpegBin,
        options: { cwd: workDir, signal: callerAc.signal },
        runner: async (_cmd, args, opts) => {
          const tmpOut = args[args.length - 1]!;
          writeFileSync(tmpOut, 'partial-mix');
          return await new Promise<never>((_, reject) => {
            opts?.signal?.addEventListener(
              'abort',
              () => reject(Object.assign(new Error('Task cancelled'), { name: 'AbortError' })),
              { once: true },
            );
          });
        },
      });
      expect(timeoutArgs).toEqual([AUDIO_FFMPEG_TIMEOUT_MS]);
      expect(mixed).toEqual({ ok: false, duckApplied: false });
      expect(readdirSync(workDir).filter((n) => n.includes('.mix-'))).toEqual([]);

      // 3) Caller abort propagates cancellation instead of being swallowed as fallback
      const abortedAc = new AbortController();
      await expect(
        mixNarrationWithBgm({
          videoAbs: srcMp4,
          voiceAbs: voiceWav,
          bgmAbs: bgmWav,
          outAbs: outMp4,
          bgmGainDb: -10,
          ffmpegBin: tools.ffmpegBin,
          options: { cwd: workDir, signal: abortedAc.signal },
          runner: async (_cmd, args, opts) => {
            const tmpOut = args[args.length - 1]!;
            writeFileSync(tmpOut, 'partial-mix');
            abortedAc.abort(new Error('user-cancelled'));
            opts?.signal?.throwIfAborted();
            return { code: 0, stdout: '', stderr: '' };
          },
        }),
      ).rejects.toThrow('user-cancelled');
      expect(readdirSync(workDir).filter((n) => n.includes('.mix-'))).toEqual([]);
    } finally {
      timeoutSpy.mockRestore();
    }
  });
});
