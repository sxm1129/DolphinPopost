import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, vi } from 'vitest';
import {
  classifyModels,
  detectScriptLanguage,
  estimateProductionCost,
  listGroupedModels,
  normalizeMaasBaseUrl,
  redactSecret,
  rewriteScriptWithLlm,
  type RewriteScriptInput,
} from '../maas-client.ts';

const baseRewriteInput: RewriteScriptInput = {
  topic: '便携咖啡机评测',
  beats: [
    { index: 0, startSec: 0, endSec: 2, originalText: '最近大家发现了吗', newText: '最近大家发现了吗', maxChars: 12 },
    { index: 1, startSec: 2, endSec: 5, originalText: '国产大七座SUV', newText: '国产大七座SUV', maxChars: 12 },
  ],
  hasSplitScreen: false,
  anchorStrategy: 'faithful_bg',
  hasPersonImage: true,
  aspect: '9:16',
};

describe('maas-client classifyModels & listGroupedModels', () => {
  it('keeps expensive and unpriced editing models in video while honoring explicit output types', () => {
    expect(classifyModels([
      { id: 'a', task: 'video_edit', pricing_unit: 'video_second', unit_price: 9999 },
      { id: 'b', task: 'video_edit' },
      { id: 'c', task: 'video_edit', output_modalities: ['text'] },
    ]).video).toEqual(['a', 'b']);
  });

  it('classifies models using structured /v1/models metadata before regex fallback', () => {
    const grouped = classifyModels([
      // Opaque IDs that have NO hint in name — rely purely on metadata
      { id: 'org/alpha-01', type: 'video' },
      { id: 'org/alpha-02', task: 'image-to-video' },
      { id: 'org/beta-01', category: 'text-to-image' },
      { id: 'org/gamma-01', capabilities: { voice_clone: true, tts: true } },
      { id: 'org/delta-01', pricing_unit: 'video_second' },
      { id: 'org/epsilon-01', architecture: { modality: 'text->image' } },
      // Vision/video-input LLM whose output is ONLY text must stay in llm only
      {
        id: 'org/vlm-reader',
        input_modalities: ['text', 'image', 'video'],
        output_modalities: ['text'],
      },
      // Multi-capability model appears in each matching group and in all
      {
        id: 'org/omni-studio',
        output_modalities: ['text', 'image', 'audio'],
      },
      // Excluded helper types stay in all only
      { id: 'org/helper-embed', type: 'embedding' },
      { id: 'org/helper-asr', type: 'asr', endpoints: ['/v1/audio/transcriptions'] },
      // Endpoint-driven video + image model
      { id: 'org/dual-gen', endpoints: ['/v1/videos/generations', '/v1/images/generations'] },
    ]);

    expect(grouped.video).toEqual(['org/alpha-01', 'org/alpha-02', 'org/delta-01', 'org/dual-gen']);
    expect(grouped.image).toEqual(['org/beta-01', 'org/dual-gen', 'org/epsilon-01', 'org/omni-studio']);
    expect(grouped.tts).toEqual(['org/gamma-01', 'org/omni-studio']);
    expect(grouped.llm).toEqual(['org/omni-studio', 'org/vlm-reader']);
    expect(grouped.all).toHaveLength(11);
    expect(grouped.all).toContain('org/helper-embed');
    expect(grouped.all).toContain('org/helper-asr');
  });

  it('supports backwards-compatible string[] fallback with generic open model ID tokens', () => {
    const grouped = classifyModels([
      'demo/t2v-fast',
      'demo/i2v-pro',
      'demo/r2v-hd',
      'demo/vid-studio',
      'demo/t2i-v1',
      'demo/i2i-edit',
      'demo/paint-xl',
      'demo/draw-fast',
      'demo/voice-clone-v2',
      'demo/speech-synth',
      'demo/audio-tts',
      'demo/cpm-voice',
      'demo/cpm-chat',
      'demo/code-coder',
      'demo/deep-reasoner',
      'demo/chat-instruct',
      'demo/text-embedding-v4',
      'demo/doc-ocr',
      'demo/speech-to-text',
    ]);

    expect(grouped.video).toEqual(['demo/i2v-pro', 'demo/r2v-hd', 'demo/t2v-fast', 'demo/vid-studio']);
    expect(grouped.image).toEqual(['demo/draw-fast', 'demo/i2i-edit', 'demo/paint-xl', 'demo/t2i-v1']);
    expect(grouped.tts).toEqual(['demo/audio-tts', 'demo/cpm-voice', 'demo/speech-synth', 'demo/voice-clone-v2']);
    expect(grouped.llm).toEqual(['demo/chat-instruct', 'demo/code-coder', 'demo/cpm-chat', 'demo/deep-reasoner']);
    expect(grouped.all).toHaveLength(19);
  });

  it('passes full raw /v1/models objects from listGroupedModels into classifyModels', async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          data: [
            { id: 'opaque/model-v', model_type: 'text-to-video' },
            { id: 'opaque/model-i', output_modalities: ['image'] },
            { id: 'opaque/model-t', tasks: ['voice-clone'] },
            { id: 'opaque/model-l', type: 'chat' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );

    const grouped = await listGroupedModels('https://maas.example', 'sk-key', mockFetch);
    expect(grouped.video).toEqual(['opaque/model-v']);
    expect(grouped.image).toEqual(['opaque/model-i']);
    expect(grouped.tts).toEqual(['opaque/model-t']);
    expect(grouped.llm).toEqual(['opaque/model-l']);
  });
});

describe('maas-client rewriteScriptWithLlm & estimateProductionCost', () => {
  it('strips <think> blocks, extracts balanced JSON from prose, and coerces string indices', async () => {
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  '<think>先分析节拍长度 {注意字数} 准备输出</think>\n以下是改写好的 JSON（注意 {不要漏掉标点}）：\n```json\n' +
                  JSON.stringify({
                    beats: [
                      { index: '0', newText: '最近大家注意到了吗' },
                      { index: '1', newText: '便携意式咖啡机' },
                    ],
                    anchorPrompt: '温暖书房定妆照',
                    brollPrompt: '咖啡萃取特写',
                  }) +
                  '\n```\n希望满意！',
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );

    const out = await rewriteScriptWithLlm('https://maas.example', 'sk-key', 'demo-llm', baseRewriteInput, mockFetch);
    expect(out.fallbackReason).toBeUndefined();
    expect(out.beats[0]?.newText).toBe('最近大家注意到了吗');
    expect(out.beats[1]?.newText).toBe('便携意式咖啡机');
    expect(out.anchorPrompt).toBe('温暖书房定妆照');
    expect(out.brollPrompt).toBe('咖啡萃取特写');
  });

  it('retries once without response_format on HTTP 400 and succeeds', async () => {
    const bodies: Array<Record<string, unknown>> = [];
    const mockFetch: typeof fetch = async (_input, init) => {
      const parsed = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
      bodies.push(parsed);
      if (bodies.length === 1) {
        return new Response('response_format json_object unsupported', { status: 400 });
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  beats: [
                    { index: 0, newText: '咖啡党看过来' },
                    { index: 1, newText: '随身手冲神器' },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    };

    const out = await rewriteScriptWithLlm('https://maas.example', 'sk-key', 'demo-llm', baseRewriteInput, mockFetch);
    expect(bodies).toHaveLength(2);
    expect(bodies[0]?.response_format).toEqual({ type: 'json_object' });
    expect(bodies[1]?.response_format).toBeUndefined();
    expect(out.fallbackReason).toBeUndefined();
    expect(out.beats[0]?.newText).toBe('咖啡党看过来');
  });

  it('does NOT retry on HTTP 401, retries with backoff on 429/503/network errors, and respects AbortSignal during backoff', async () => {
    // 401: zero retries
    let calls401 = 0;
    const fetch401: typeof fetch = async () => {
      calls401 += 1;
      return new Response('unauthorized', { status: 401 });
    };
    const out401 = await rewriteScriptWithLlm('https://maas.example', 'sk-key', 'demo-llm', baseRewriteInput, fetch401);
    expect(calls401).toBe(1);
    expect(out401.fallbackReason).toContain('401');
    expect(out401.beats[0]?.newText).toBe(baseRewriteInput.beats[0]?.originalText);

    // 429 with Retry-After: 0 -> succeeds on 3rd attempt (2 retries)
    let calls429 = 0;
    const fetch429: typeof fetch = async () => {
      calls429 += 1;
      if (calls429 < 3) {
        return new Response('rate limit', { status: 429, headers: { 'retry-after': '0' } });
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  beats: [
                    { index: 0, newText: '咖啡机真好用' },
                    { index: 1, newText: '户外随时手冲' },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200 },
      );
    };
    const out429 = await rewriteScriptWithLlm('https://maas.example', 'sk-key', 'demo-llm', baseRewriteInput, fetch429);
    expect(calls429).toBe(3);
    expect(out429.fallbackReason).toBeUndefined();
    expect(out429.beats[0]?.newText).toBe('咖啡机真好用');

    // Persistent 503 on non-idempotent POST -> zero blind retries (1 attempt only) to avoid duplicate billing
    let calls503 = 0;
    const fetch503: typeof fetch = async () => {
      calls503 += 1;
      return new Response('unavailable', { status: 503, headers: { 'retry-after': '0' } });
    };
    const out503 = await rewriteScriptWithLlm('https://maas.example', 'sk-key', 'demo-llm', baseRewriteInput, fetch503);
    expect(calls503).toBe(1);
    expect(out503.fallbackReason).toContain('503');

    // Pre-connect refusal (ECONNREFUSED) -> retries and succeeds; ambiguous fetch failed -> 1 attempt only
    let callsNet = 0;
    const fetchNet: typeof fetch = async () => {
      callsNet += 1;
      if (callsNet === 1) {
        const err = Object.assign(new TypeError('fetch failed'), {
          cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }),
        });
        throw err;
      }
      return new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  beats: [
                    { index: 0, newText: '重连成功啦' },
                    { index: 1, newText: '随时喝热咖啡' },
                  ],
                }),
              },
            },
          ],
        }),
        { status: 200 },
      );
    };
    const outNet = await rewriteScriptWithLlm('https://maas.example', 'sk-key', 'demo-llm', baseRewriteInput, fetchNet);
    expect(callsNet).toBe(2);
    expect(outNet.fallbackReason).toBeUndefined();
    expect(outNet.beats[0]?.newText).toBe('重连成功啦');

    let callsReset = 0;
    const fetchReset: typeof fetch = async () => {
      callsReset += 1;
      throw Object.assign(new TypeError('fetch failed'), {
        cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }),
      });
    };
    const outReset = await rewriteScriptWithLlm('https://maas.example', 'sk-key', 'demo-llm', baseRewriteInput, fetchReset);
    expect(callsReset).toBe(1);
    expect(outReset.fallbackReason).toBeTruthy();

    // AbortSignal cancels retry backoff promptly
    const ac = new AbortController();
    let callsAbort = 0;
    const fetchAbort: typeof fetch = async () => {
      callsAbort += 1;
      setTimeout(() => ac.abort(), 15);
      return new Response('rate limit', { status: 429, headers: { 'retry-after': '5' } });
    };
    await expect(
      rewriteScriptWithLlm('https://maas.example', 'sk-key', 'demo-llm', { ...baseRewriteInput, signal: ac.signal }, fetchAbort),
    ).rejects.toThrow(/cancelled/i);
    expect(callsAbort).toBe(1);
  });

  it('returns explicit fallbackReason when LLM returns malformed JSON or empty beats', async () => {
    const badJsonFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: '抱歉我无法完成该请求' } }] }), { status: 200 });
    const out1 = await rewriteScriptWithLlm('https://maas.example', 'sk-key', 'demo-llm', baseRewriteInput, badJsonFetch);
    expect(out1.fallbackReason).toBeTruthy();

    const emptyBeatsFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: '{"beats":[]}' } }] }), { status: 200 });
    const out2 = await rewriteScriptWithLlm(
      'https://maas.example',
      'sk-key',
      'demo-llm',
      baseRewriteInput,
      emptyBeatsFetch,
    );
    expect(out2.fallbackReason).toBeTruthy();

    const mismatchedIndexFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: '{"beats":[{"index":99,"newText":"错位台词"}]}' } }] }), {
        status: 200,
      });
    const out3 = await rewriteScriptWithLlm(
      'https://maas.example',
      'sk-key',
      'demo-llm',
      baseRewriteInput,
      mismatchedIndexFetch,
    );
    expect(out3.fallbackReason).toBeTruthy();
    expect(out3.beats[0]?.newText).toBe(baseRewriteInput.beats[0]?.originalText);
  });

  it('propagates AbortSignal cancellation in rewriteScriptWithLlm and estimateProductionCost', async () => {
    const ac = new AbortController();
    ac.abort();

    const neverFetch: typeof fetch = async () => {
      throw new Error('should not fetch when already aborted');
    };

    await expect(
      rewriteScriptWithLlm('https://maas.example', 'sk-key', 'demo-llm', { ...baseRewriteInput, signal: ac.signal }, neverFetch),
    ).rejects.toThrow(/cancelled/i);

    await expect(
      estimateProductionCost(
        'https://maas.example',
        'sk-key',
        { llm: 'demo-llm', image: 'demo-img', video: 'demo-vid', videoResolution: '480P', tts: 'demo-tts' },
        [{ id: 'host-talk', kind: 'host_talk', seconds: 8, aspect: '9:16', prompt: 'p' }],
        'native_host',
        20,
        neverFetch,
        ac.signal,
      ),
    ).rejects.toThrow(/cancelled/i);
  });

  it('keeps async-video/tts-async/fasttts-v1, excludes lip-sync, and classifies i2i/edit/v2v/t2a metadata tokens', () => {
    const grouped = classifyModels([
      'demo/async-video',
      'demo/tts-async',
      'demo/fasttts-v1',
      'demo/lip-sync-v1',
      'demo/lipsync-pro',
      'demo/video-sync',
      'demo/asr-stt',
      { id: 'opaque/i2i', task: 'image-to-image' },
      { id: 'opaque/iedit', task: 'image-editing' },
      { id: 'opaque/v2v', task: 'video-to-video' },
      { id: 'opaque/t2a', task: 'text-to-audio' },
    ]);

    expect(grouped.video).toEqual(['demo/async-video', 'opaque/v2v']);
    expect(grouped.image).toEqual(['opaque/i2i', 'opaque/iedit']);
    expect(grouped.tts).toEqual(['demo/fasttts-v1', 'demo/tts-async', 'opaque/t2a']);
    expect(grouped.llm).toEqual([]);
    expect(grouped.all).toHaveLength(11);
  });

  it('redacts raw and URL-encoded apiKey in rewriteScriptWithLlm fallbackReason (HTTP error and thrown error)', async () => {
    const secret = 'sk-secret/key+abc=123';
    const encoded = encodeURIComponent(secret);
    expect(redactSecret(`a ${secret} b ${encoded} c`, secret)).toBe('a [REDACTED] b [REDACTED] c');

    const httpLeakFetch: typeof fetch = async () =>
      new Response(`invalid bearer ${secret} encoded=${encoded}`, { status: 401 });
    const outHttp = await rewriteScriptWithLlm('https://maas.example', secret, 'demo-llm', baseRewriteInput, httpLeakFetch);
    expect(outHttp.fallbackReason).toContain('401');
    expect(outHttp.fallbackReason).toContain('[REDACTED]');
    expect(outHttp.fallbackReason).not.toContain(secret);
    expect(outHttp.fallbackReason).not.toContain(encoded);

    const boundarySecret = 'sk-boundary-secret-value-9999';
    const boundaryFetch: typeof fetch = async () =>
      new Response(`${'x'.repeat(190)}${boundarySecret} tail`, { status: 500 });
    const outBoundary = await rewriteScriptWithLlm(
      'https://maas.example',
      boundarySecret,
      'demo-llm',
      baseRewriteInput,
      boundaryFetch,
    );
    expect(outBoundary.fallbackReason).not.toContain('sk-boundary');

    const throwLeakFetch: typeof fetch = async () => {
      throw new Error(`network fail with ${secret} and ${encoded}`);
    };
    const outErr = await rewriteScriptWithLlm('https://maas.example', secret, 'demo-llm', baseRewriteInput, throwLeakFetch);
    expect(outErr.fallbackReason).toContain('[REDACTED]');
    expect(outErr.fallbackReason).not.toContain(secret);
    expect(outErr.fallbackReason).not.toContain(encoded);
  });

  it('returns matched partial beats WITH explicit fallbackReason when LLM omits some beat indices', async () => {
    const partialFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: JSON.stringify({
                  beats: [{ index: 0, newText: '改写第一句' }],
                  anchorPrompt: '新定妆照',
                  brollPrompt: '新空镜',
                }),
              },
            },
          ],
        }),
        { status: 200 },
      );

    const out = await rewriteScriptWithLlm('https://maas.example', 'sk-key', 'demo-llm', baseRewriteInput, partialFetch);
    expect(out.beats[0]?.newText).toBe('改写第一句');
    expect(out.beats[1]?.newText).toBe(baseRewriteInput.beats[1]?.originalText);
    expect(out.partialRewrite).toBe(true);
    expect(out.fallbackReason).toContain('1');
    expect(out.fallbackReason).toContain('缺失索引');
  });

  it('picks ```json fence over earlier example fence and strips unclosed <think>', async () => {
    const multiFenceFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  '<think>分析中...</think>\n参考格式：\n```text\n{"beats":[{"index":0,"newText":"错误示例"}]}\n```\n输出：\n```json\n' +
                  JSON.stringify({
                    beats: [
                      { index: 0, newText: '正确第一句' },
                      { index: 1, newText: '正确第二句' },
                    ],
                  }) +
                  '\n```',
              },
            },
          ],
        }),
        { status: 200 },
      );
    const out1 = await rewriteScriptWithLlm('https://maas.example', 'sk-key', 'demo-llm', baseRewriteInput, multiFenceFetch);
    expect(out1.fallbackReason).toBeUndefined();
    expect(out1.beats[0]?.newText).toBe('正确第一句');
    expect(out1.beats[1]?.newText).toBe('正确第二句');

    const unclosedThinkFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content: '<think>推理泄露 {"beats":[{"index":0,"newText":"不应解析"},{"index":1,"newText":"不应解析"}]}',
              },
            },
          ],
        }),
        { status: 200 },
      );
    const out2 = await rewriteScriptWithLlm('https://maas.example', 'sk-key', 'demo-llm', baseRewriteInput, unclosedThinkFetch);
    expect(out2.fallbackReason).toBeTruthy();
    expect(out2.beats[0]?.newText).toBe(baseRewriteInput.beats[0]?.originalText);
  });

  it('normalizes MaaS baseUrl (strips trailing slashes & single /v1, rejects userinfo/query/hash) and ignores non-positive cny_per_sec', async () => {
    expect(normalizeMaasBaseUrl('https://maas.example/v1/')).toBe('https://maas.example');
    expect(normalizeMaasBaseUrl('https://maas.example/api/v1///')).toBe('https://maas.example/api');
    expect(normalizeMaasBaseUrl('https://maas.example/v1/v1')).toBe('https://maas.example/v1');
    expect(normalizeMaasBaseUrl('')).toBe('');
    expect(() => normalizeMaasBaseUrl('https://user:pass@maas.example')).toThrow(/userinfo/i);
    expect(() => normalizeMaasBaseUrl('https://maas.example/v1?key=1')).toThrow(/query|hash/i);
    expect(() => normalizeMaasBaseUrl('https://maas.example/v1#frag')).toThrow(/query|hash/i);

    const seenUrls: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      seenUrls.push(String(input));
      if (String(input).endsWith('/v1/models')) {
        return new Response(JSON.stringify({ data: ['demo/chat'] }), { status: 200 });
      }
      return new Response(
        JSON.stringify({
          data: {
            pricing_tiers: {
              '480P': { cny_per_sec: -2 },
            },
          },
        }),
        { status: 200 },
      );
    };

    await listGroupedModels('https://maas.example/v1/', 'sk-key', mockFetch);
    const est = await estimateProductionCost(
      'https://maas.example/v1/',
      'sk-key',
      { llm: 'demo-llm', image: 'demo-img', video: 'demo-vid', videoResolution: '480P', tts: 'demo-tts' },
      [{ id: 'host-talk', kind: 'host_talk', seconds: 5, aspect: '9:16', prompt: 'p' }],
      'native_host',
      10,
      mockFetch,
    );
    expect(seenUrls).toEqual([
      'https://maas.example/v1/models',
      'https://maas.example/v1/models/demo-vid',
    ]);
    expect(est.items[0]?.estimatedCny).toBeNull();
    expect(est.totalCny).toBeNull();
  });

  it('excludes transcribe/upscale metadata inflections from llm/image classification', () => {
    const grouped = classifyModels([
      { id: 'asr-meta-1', task: 'transcribe', modalities: ['text'] },
      { id: 'upscale-meta-1', capabilities: ['image-upscaling'], output_modalities: ['text'] },
    ]);
    expect(grouped.llm).toEqual([]);
    expect(grouped.image).toEqual([]);
    expect(grouped.all).toEqual(['asr-meta-1', 'upscale-meta-1']);
  });

  it('redacts raw, uppercase/lowercase percent-encoded, and JSON-escaped secret variants', () => {
    const secret = 'sk-a/b+c"d\\e';
    const encUpper = encodeURIComponent(secret);
    const encLower = encUpper.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase());
    const jsonEsc = JSON.stringify(secret).slice(1, -1);
    expect(encLower).not.toBe(encUpper);
    expect(jsonEsc).not.toBe(secret);
    const out = redactSecret(`raw=${secret} up=${encUpper} lo=${encLower} json=${jsonEsc}`, secret);
    expect(out).toBe('raw=[REDACTED] up=[REDACTED] lo=[REDACTED] json=[REDACTED]');
  });

  it('prioritizes i2v before image, excludes non-gen models, classifies opaque models via metadata, and supports bare/models responses', async () => {
    const grouped = classifyModels([
      'demo/alpha-image2video',
      'demo/beta-image-to-video',
      'demo/img2vid-turbo',
      'demo/t2v-2',
      'demo/r2v-3',
      'demo/v2v-gen4',
      'demo/vid-pro',
      { id: 'demo/opaque-video-1', output_modality: 'video' },
      { id: 'demo/opaque-video-edit', supports_video_edit: true },
      'demo/t2i-pro',
      'demo/i2i-turbo',
      'demo/paint-3',
      'demo/voice-gen-v2',
      'demo/speech-synth-turbo',
      'demo/chat-audio-model',
      'demo/instruct-vision',
      'demo/asr-large',
      'demo/stt-small',
      'demo/embed-v3',
      'demo/rerank-v2',
      { id: 'opaque/vlm-itt', task: 'image-text-to-text' },
    ]);

    expect(grouped.video).toEqual([
      'demo/alpha-image2video',
      'demo/beta-image-to-video',
      'demo/img2vid-turbo',
      'demo/opaque-video-1',
      'demo/opaque-video-edit',
      'demo/r2v-3',
      'demo/t2v-2',
      'demo/v2v-gen4',
      'demo/vid-pro',
    ]);
    expect(grouped.image).toEqual(['demo/i2i-turbo', 'demo/paint-3', 'demo/t2i-pro']);
    expect(grouped.tts).toEqual(['demo/speech-synth-turbo', 'demo/voice-gen-v2']);
    expect(grouped.llm).toEqual(['demo/chat-audio-model', 'demo/instruct-vision', 'opaque/vlm-itt']);

    // Bare-array response
    const bareRes = await listGroupedModels(
      'https://maas.example',
      'sk-key',
      async () => new Response(JSON.stringify(['demo/t2i-fast', 'demo/t2v-turbo']), { status: 200 }),
    );
    expect(bareRes.image).toEqual(['demo/t2i-fast']);
    expect(bareRes.video).toEqual(['demo/t2v-turbo']);

    // { models: [...] } response
    const modelsRes = await listGroupedModels(
      'https://maas.example',
      'sk-key',
      async () => new Response(JSON.stringify({ models: [{ id: 'demo/tts-v1' }] }), { status: 200 }),
    );
    expect(modelsRes.tts).toEqual(['demo/tts-v1']);

    // Truncated + redacted HTTP error snippet
    const secret = 'sk-models-secret-999';
    await expect(
      listGroupedModels(
        'https://maas.example',
        secret,
        async () => new Response(`bad key ${secret} ${'z'.repeat(250)}`, { status: 500 }),
      ),
    ).rejects.toThrow(/HTTP 500: bad key \[REDACTED\]/);
  });

  it.each([2, null])('prices one full clip per independent layer with one model lookup at %s', async (price) => {
    const fetchPrice = vi.fn(async () => Response.json({ data: {
      currency: 'CNY', pricing_unit: 'video_second', unit_price: price,
    } }));
    const estimate = await estimateProductionCost(
      'https://example.invalid', 'fixture', { llm: 'l', image: 'i', video: 'v', videoResolution: '720P', tts: 't' },
      ['old', 'source-edit', 'source-edit'].map(id => ({ id, kind: 'host_talk' as const, seconds: 6, aspect: '9:16', prompt: 'p' })),
      'native_host', 0, fetchPrice, undefined, { sourceEdit: true, editLayers: [{ label: '人物' }, { label: '商品' }] },
    );
    expect(fetchPrice).toHaveBeenCalledTimes(1);
    const estimatedCny = price === null ? null : 12;
    expect(estimate.items).toMatchObject([
      { clipId: 'source-edit', label: '图层 1 · 人物 · 视频输出', estimatedCny },
      { clipId: 'source-edit', label: '图层 2 · 商品 · 视频输出', estimatedCny },
    ]);
    expect(estimate.omittedCosts).toEqual(price === null
      ? ['原视频输入', '图层 1 · 人物 · 视频输出', '图层 2 · 商品 · 视频输出'] : ['原视频输入']);
    expect(estimate.totalCny).toBeNull();
  });

  it('prices narration separately from each source edit layer', async () => {
    const estimate = await estimateProductionCost(
      'https://example.invalid', 'fixture', { llm: 'l', image: 'i', video: 'v', videoResolution: '720P', tts: 't' },
      [{ id: 'source-edit', kind: 'host_talk', seconds: 6, aspect: '9:16', prompt: 'p' }],
      'clone_narration', 1000, async url => Response.json({ data: { currency: 'CNY',
        pricing_unit: String(url).endsWith('/t') ? '1k_chars' : 'video_second', unit_price: 2 } }),
      undefined, { sourceEdit: true, editNarration: true, editLayers: [{ label: 'A' }, { label: 'B' }] },
    );
    expect(estimate.items.map(i => [i.clipId, i.estimatedCny])).toEqual([['source-edit', 12], ['source-edit', 12], [undefined, 2]]);
    expect(estimate.omittedCosts).toEqual(['原视频输入']);
  });

  it.each([9999, null, 'invalid'])('estimates only source edit output for price %s', async (price) => {
    const pricing = price === 'invalid' ? { pricing_unit: 42 } : { pricing_unit: 'video_second', unit_price: price };
    const fetchPrice = vi.fn(async () => Response.json({ data: { currency: 'CNY', ...pricing } }));
    const estimate = await estimateProductionCost(
      'https://example.invalid', 'fixture', { llm: 'l', image: 'i', video: 'v', videoResolution: '720P', tts: 't' },
      ['old', 'source-edit'].map(id => ({ id, kind: 'host_talk' as const, seconds: 6, aspect: '9:16', prompt: 'p' })),
      'clone_narration', 100, fetchPrice, undefined, { sourceEdit: true, includeAnchorImage: true },
    );
    expect(fetchPrice).toHaveBeenCalledExactlyOnceWith('https://example.invalid/v1/models/v', expect.anything());
    const estimatedCny = price === 9999 ? 59994 : null;
    expect(estimate.items).toMatchObject([{ clipId: 'source-edit', label: '原视频编辑输出', estimatedCny }]);
    expect(estimate.omittedCosts).toEqual(estimatedCny === null ? ['原视频输入', '原视频编辑输出'] : ['原视频输入']);
    expect(estimate.totalCny).toBeNull();
  });

  it('computes accurate estimateProductionCost with strict currency, pricing_unit, case-insensitive tiers, numeric strings, anchor image, TTS unmark, and omittedCosts', async () => {
    const models = {
      llm: 'demo-llm',
      image: 'demo-img',
      video: 'demo-vid',
      videoResolution: '480P' as const,
      tts: 'demo-tts',
    };
    const shots = [{ id: 'host-talk', kind: 'host_talk' as const, seconds: 5, aspect: '9:16', prompt: 'p' }];

    // Case 1: Confirmed CNY with string prices, lowercase tier key "480p", per_1k_chars, anchor image_price
    const cnyFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/demo-vid')) {
        return new Response(
          JSON.stringify({ data: { currency: 'CNY', pricing_unit: 'video_second', pricing_tiers: { '480p': { unit_price: '0.12' } } } }),
          { status: 200 },
        );
      }
      if (url.endsWith('/demo-img')) {
        return new Response(JSON.stringify({ data: { currency: 'CNY', image_price: '0.25' } }), { status: 200 });
      }
      if (url.endsWith('/demo-tts')) {
        return new Response(JSON.stringify({ data: { currency: 'CNY', pricing_unit: '1k_chars', unit_price: '1.00' } }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };
    const est1 = await estimateProductionCost(
      'https://maas.example',
      'sk-key',
      models,
      shots,
      'clone_narration',
      999,
      cnyFetch,
      undefined,
      { includeAnchorImage: true, ttsText: '*你好*😀世界' },
    );
    expect(est1.currency).toBe('CNY');
    // image=0.25, video=5*0.12=0.60, tts=5 codepoints/1000*1=0.005 (0.855 -> toFixed(2) === 0.85 in IEEE-754)
    expect(est1.items.map((i) => i.estimatedCny)).toEqual([0.25, 0.6, 0.005]);
    expect(est1.totalCny).toBe(0.85);
    expect(est1.omittedCosts).toEqual(['LLM 文案改写']);

    // Case 2: Non-CNY currency & output_price_per_m fallback MUST NOT be guessed as CNY
    const usdFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/demo-vid')) {
        return new Response(JSON.stringify({ data: { currency: 'USD', output_price_per_m: '14.26' } }), { status: 200 });
      }
      if (url.endsWith('/demo-tts')) {
        return new Response(JSON.stringify({ data: { currency: 'CNY', pricing_unit: 'per_1m_chars', unit_price: '100' } }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };
    const est2 = await estimateProductionCost('https://maas.example', 'sk-key', models, shots, 'clone_narration', 1000, usdFetch);
    expect(est2.totalCny).toBeNull();
    expect(est2.currency).toBeNull();
    expect(est2.items[0]?.estimatedCny).toBeNull();
    expect(est2.items[1]?.estimatedCny).toBe(0.1);
    expect(est2.omittedCosts).toContain('LLM 文案改写');
    expect(est2.omittedCosts).toContain('主口播/主体视频');
    expect(est2.note).toContain('USD');

    // Case 3: Missing currency on unit_price -> currency null + note; TTS audio_second & per_request & unknown unit
    const unknownUnitFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/demo-vid')) {
        return new Response(JSON.stringify({ data: { pricing_unit: 'video_second', unit_price: '0.5' } }), { status: 200 });
      }
      if (url.endsWith('/demo-tts')) {
        return new Response(JSON.stringify({ data: { currency: 'CNY', pricing_unit: 'mystery_unit', unit_price: '2' } }), { status: 200 });
      }
      return new Response('{}', { status: 404 });
    };
    const est3 = await estimateProductionCost('https://maas.example', 'sk-key', models, shots, 'clone_narration', 50, unknownUnitFetch);
    expect(est3.currency).toBeNull();
    expect(est3.totalCny).toBeNull();
    expect(est3.items[0]?.estimatedCny).toBeNull();
    expect(est3.items[1]?.estimatedCny).toBeNull();
    expect(est3.note).toContain('币种');
    expect(est3.note).toContain('单位未知');

    const audioSecEst = await estimateProductionCost(
      'https://maas.example',
      'sk-key',
      models,
      shots,
      'clone_narration',
      10,
      async (input) =>
        String(input).endsWith('/demo-tts')
          ? new Response(JSON.stringify({ data: { currency: 'CNY', pricing_unit: 'audio_second', unit_price: '0.1' } }), { status: 200 })
          : new Response('{}', { status: 404 }),
    );
    expect(audioSecEst.items[1]?.estimatedCny).toBe(0.5);

    const shortShots = await estimateProductionCost(
      'https://example.invalid', 'fixture', models,
      Array.from({ length: 10 }, (_, i) => ({ ...shots[0]!, id: String(i), seconds: 4, timelineStartSec: i, timelineEndSec: i + 1 })),
      'clone_narration', 20,
      async input => Response.json({ data: {
        currency: 'CNY', pricing_unit: String(input).endsWith('/demo-tts') ? 'audio_second' : 'video_second', unit_price: 1,
      } }),
    );
    expect(shortShots.items.at(-1)).toMatchObject({ estimatedCny: 10, detail: '约 10s（20 字）' });
    expect(shortShots.items.slice(0, 10).every(item => item.estimatedCny === 4)).toBe(true);

    const reqEst = await estimateProductionCost(
      'https://maas.example',
      'sk-key',
      models,
      shots,
      'clone_narration',
      10,
      async (input) =>
        String(input).endsWith('/demo-tts')
          ? new Response(JSON.stringify({ data: { currency: 'CNY', pricing_unit: 'per_request', unit_price: '0.3' } }), { status: 200 })
          : new Response('{}', { status: 404 }),
    );
    expect(reqEst.items[1]?.estimatedCny).toBe(0.3);
  });

  it('hardens rewriteScriptWithLlm: max_tokens, finish_reason=length, object-with-beats, non-zh prompt, dual caps, duplicate indices, and capacity repair retry', async () => {
    // 1. finish_reason === 'length' gives explicit truncation error & max_tokens: 4096 is sent
    let capturedBody: Record<string, unknown> = {};
    const truncatedOut = await rewriteScriptWithLlm(
      'https://maas.example',
      'sk-key',
      'demo-llm',
      baseRewriteInput,
      async (_input, init) => {
        capturedBody = JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>;
        return new Response(
          JSON.stringify({ choices: [{ finish_reason: 'length', message: { content: '' } }] }),
          { status: 200 },
        );
      },
    );
    expect(capturedBody.max_tokens).toBe(4096);
    expect(truncatedOut.fallbackReason).toContain('finish_reason=length');

    // 2. Prefers JSON object containing beats array over earlier prose object
    const proseOut = await rewriteScriptWithLlm(
      'https://maas.example',
      'sk-key',
      'demo-llm',
      baseRewriteInput,
      async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content:
                    '说明 {"meta":"example"} 正式结果：{"beats":[{"index":0,"newText":"便携咖啡神器"},{"index":1,"newText":"露营也能手冲"}]}',
                },
              },
            ],
          }),
          { status: 200 },
        ),
    );
    expect(proseOut.fallbackReason).toBeUndefined();
    expect(proseOut.beats[0]?.newText).toBe('便携咖啡神器');

    // 3. Non-Chinese language omits Mandarin-only instructions & passes dual caps / unmarkedLen
    let enPromptText = '';
    const enOut = await rewriteScriptWithLlm(
      'https://maas.example',
      'sk-key',
      'demo-llm',
      {
        topic: 'Portable espresso maker',
        language: 'en',
        aspect: '16:9',
        hasSplitScreen: false,
        anchorStrategy: 'faithful_bg',
        hasPersonImage: true,
        beats: [
          {
            index: 0,
            startSec: 0,
            endSec: 2,
            originalText: '*Hello* world',
            newText: '*Hello* world',
            maxCjk: 10,
            maxLatin: 20,
          },
        ],
      },
      async (_input, init) => {
        enPromptText = String(init?.body ?? '');
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ beats: [{ index: 0, newText: 'Fresh coffee anywhere' }] }) } }],
          }),
          { status: 200 },
        );
      },
    );
    expect(enPromptText).not.toContain('适合中文短视频口播');
    expect(enPromptText).not.toContain('±2字');
    expect(enPromptText).toContain('maxCjk=10');
    expect(enPromptText).toContain('maxLatin=20');
    expect(enPromptText).toContain('unmarkedLen=11');
    expect(enOut.fallbackReason).toContain('超出容量上限'); // "Fresh coffee anywhere" is 21 > 20

    // 4. Duplicate beat indices reported cleanly & 1 repair retry shrinks over-capacity beat
    let repairCalls = 0;
    const repairOut = await rewriteScriptWithLlm(
      'https://maas.example',
      'sk-key',
      'demo-llm',
      {
        ...baseRewriteInput,
        beats: [
          { index: 0, startSec: 0, endSec: 2, originalText: '大家看过来', newText: '大家看过来', maxChars: 6 },
          { index: 1, startSec: 2, endSec: 4, originalText: '好物推荐', newText: '好物推荐', maxChars: 6 },
        ],
      },
      async () => {
        repairCalls += 1;
        if (repairCalls === 1) {
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      beats: [
                        { index: 0, newText: '这是一句明显超长的第一句' },
                        { index: 0, newText: '重复的零号句' },
                        { index: 1, newText: '咖啡神器' },
                      ],
                    }),
                  },
                },
              ],
            }),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    beats: [
                      { index: 0, newText: '便携咖啡机' },
                      { index: 1, newText: '随时喝手冲' },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        );
      },
    );
    expect(repairCalls).toBe(2);
    expect(repairOut.fallbackReason).toBeUndefined();
    expect(repairOut.beats[0]?.newText).toBe('便携咖啡机');

    // Duplicate index without repair still surfaces warning
    const dupOut = await rewriteScriptWithLlm(
      'https://maas.example',
      'sk-key',
      'demo-llm',
      baseRewriteInput,
      async () =>
        new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    beats: [
                      { index: 0, newText: '第一句保留' },
                      { index: 0, newText: '第一句重复' },
                      { index: 1, newText: '第二句正常' },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        ),
    );
    expect(dupOut.beats[0]?.newText).toBe('第一句保留');
    expect(dupOut.fallbackReason).toContain('重复节拍索引');
  });

  it('[P1-10] detects Japanese Kanji+Kana scripts as ja instead of zh in detectScriptLanguage and rewriteScriptWithLlm', async () => {
    const jaText = '今日の動画では新しいコーヒーマシンを紹介します';
    const jaBeats = [{ index: 0, startSec: 0, endSec: 4, originalText: jaText, newText: jaText }];
    expect(detectScriptLanguage(undefined, jaBeats)).toBe('ja');
    expect(detectScriptLanguage('auto', jaBeats)).toBe('ja');
    expect(detectScriptLanguage(undefined, jaBeats, 'unknown')).toBe('ja');

    // [R1] Single decorative Kana particle in a Chinese script must stay 'zh'
    const zhWithNo = '我今天买了一杯超级好喝の咖啡推荐给大家';
    expect(detectScriptLanguage(undefined, [{ originalText: zhWithNo, newText: zhWithNo }])).toBe('zh');
    const jaMixed = '今日の新作コーヒーを紹介します';
    expect(detectScriptLanguage(undefined, [{ originalText: jaMixed, newText: jaMixed }])).toBe('ja');

    let sentBody = '';
    const out = await rewriteScriptWithLlm(
      'https://maas.example',
      'sk-key',
      'demo-llm',
      {
        topic: '新コーヒーマシン',
        beats: jaBeats,
        hasSplitScreen: false,
        anchorStrategy: 'faithful_bg',
        hasPersonImage: false,
        aspect: '9:16',
      },
      async (_input, init) => {
        sentBody = String(init?.body ?? '');
        return new Response(
          JSON.stringify({
            choices: [{ message: { content: JSON.stringify({ beats: [{ index: 0, newText: '新しいコーヒーマシン紹介' }] }) } }],
          }),
          { status: 200 },
        );
      },
    );
    expect(out.fallbackReason).toBeUndefined();
    expect(sentBody).toContain('in language \\"ja\\"');
    expect(sentBody).not.toContain('适合中文短视频口播');
    expect(sentBody).toContain('目标语言：ja');
  });

  it('[P1-11] redacts mixed-case percent-encoded UTF-8 and \\/-escaped JSON secrets', () => {
    const secret = 'sk-a/b+中🔑=1';
    const encoded = encodeURIComponent(secret);
    const mixedEncoded = encoded
      .replace(/%2F/g, '%2f')
      .replace(/%2B/g, '%2B')
      .replace(/%E4/g, '%e4')
      .replace(/%B8/g, '%B8')
      .replace(/%AD/g, '%ad')
      .replace(/%F0/g, '%f0')
      .replace(/%9F/g, '%9F')
      .replace(/%94/g, '%94')
      .replace(/%91/g, '%91');
    const slashEscaped = JSON.stringify(secret).slice(1, -1).replace(/\//g, '\\/');
    expect(mixedEncoded).not.toBe(encoded);
    expect(slashEscaped).toContain('\\/');

    const redacted = redactSecret(`raw=${secret} mix=${mixedEncoded} slash=${slashEscaped}`, secret);
    expect(redacted).toBe('raw=[REDACTED] mix=[REDACTED] slash=[REDACTED]');
  });

  it('[P1-12] avoids classifyModels false positives, keeps i2v+audio as video, and classifies per_1k_chars/1k_chars/per_1m_chars as tts', () => {
    const grouped = classifyModels([
      'org/withdrawal-v2',
      'org/cyclone-7b',
      'org/invoice-7b',
      'org/video-qa-7b',
      'org/image-caption-7b',
      { id: 'org/i2v-with-audio-meta', task: 'image-to-video', capabilities: { audio: true } },
      { id: 'org/i2v-only-audio-cap', capabilities: { audio: true } },
      { id: 'opaque/tts-unit-a', pricing_unit: 'per_1k_chars' },
      { id: 'opaque/tts-unit-b', pricing_unit: '1k_chars' },
      { id: 'opaque/tts-unit-c', pricing_unit: 'per_1m_chars' },
    ]);

    expect(grouped.image).toEqual([]);
    expect(grouped.video).toEqual(['org/i2v-only-audio-cap', 'org/i2v-with-audio-meta']);
    expect(grouped.tts).toEqual(['opaque/tts-unit-a', 'opaque/tts-unit-b', 'opaque/tts-unit-c']);
    expect(grouped.llm).toEqual([
      'org/cyclone-7b',
      'org/image-caption-7b',
      'org/invoice-7b',
      'org/video-qa-7b',
      'org/withdrawal-v2',
    ]);

    // [R1] Concatenated generic TTS capability tokens still classify as tts without metadata
    const ttsGrouped = classifyModels([
      'org/voicegen-v1',
      'org/voicesynth-v2',
      'org/voiceclone-pro',
      'org/voicebox-1',
    ]);
    expect(ttsGrouped.tts).toEqual([
      'org/voicebox-1',
      'org/voiceclone-pro',
      'org/voicegen-v1',
      'org/voicesynth-v2',
    ]);
  });

  it('[P1-13] falls back max_tokens -> max_completion_tokens -> omit on 400/422 and composes with response_format fallback', async () => {
    const bodies1: Array<Record<string, unknown>> = [];
    const out1 = await rewriteScriptWithLlm(
      'https://maas.example',
      'sk-key',
      'demo-llm',
      baseRewriteInput,
      async (_input, init) => {
        bodies1.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        if (bodies1.length === 1) {
          return new Response("Unsupported parameter: 'max_tokens'. Use 'max_completion_tokens' instead.", { status: 400 });
        }
        if (bodies1.length === 2) {
          return new Response('response_format json_object is not supported', { status: 422 });
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    beats: [
                      { index: 0, newText: '咖啡机推荐' },
                      { index: 1, newText: '便携又好用' },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        );
      },
    );
    expect(out1.fallbackReason).toBeUndefined();
    expect(bodies1).toHaveLength(3);
    expect(bodies1[0]?.max_tokens).toBe(4096);
    expect(bodies1[0]?.max_completion_tokens).toBeUndefined();
    expect(bodies1[0]?.response_format).toEqual({ type: 'json_object' });
    expect(bodies1[1]?.max_tokens).toBeUndefined();
    expect(bodies1[1]?.max_completion_tokens).toBe(4096);
    expect(bodies1[1]?.response_format).toEqual({ type: 'json_object' });
    expect(bodies1[2]?.max_tokens).toBeUndefined();
    expect(bodies1[2]?.max_completion_tokens).toBe(4096);
    expect(bodies1[2]?.response_format).toBeUndefined();

    // Reject both max_tokens and max_completion_tokens -> omits both cleanly without infinite retry
    const bodies2: Array<Record<string, unknown>> = [];
    const out2 = await rewriteScriptWithLlm(
      'https://maas.example',
      'sk-key',
      'demo-llm',
      baseRewriteInput,
      async (_input, init) => {
        bodies2.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
        if (bodies2.length === 1) {
          return new Response('max_tokens unsupported', { status: 400 });
        }
        if (bodies2.length === 2) {
          return new Response('max_completion_tokens unsupported', { status: 422 });
        }
        return new Response(
          JSON.stringify({
            choices: [
              {
                message: {
                  content: JSON.stringify({
                    beats: [
                      { index: 0, newText: '省略上限成功' },
                      { index: 1, newText: '随时喝咖啡' },
                    ],
                  }),
                },
              },
            ],
          }),
          { status: 200 },
        );
      },
    );
    expect(out2.fallbackReason).toBeUndefined();
    expect(bodies2).toHaveLength(3);
    expect(bodies2[0]?.max_tokens).toBe(4096);
    expect(bodies2[1]?.max_completion_tokens).toBe(4096);
    expect(bodies2[2]?.max_tokens).toBeUndefined();
    expect(bodies2[2]?.max_completion_tokens).toBeUndefined();
  });

  it('[Batch1] never retries paid POST on 200 null/bad JSON, TimeoutError, or 500/504, and respects negative Retry-After', async () => {
    let nullCalls = 0;
    const outNull = await rewriteScriptWithLlm('https://maas.example', 'sk-key', 'demo-llm', baseRewriteInput, async () => {
      nullCalls += 1;
      return new Response('null', { status: 200 });
    });
    expect(nullCalls).toBe(1);
    expect(outNull.fallbackReason).toContain('Malformed chat completion envelope');

    let synCalls = 0;
    const outSyn = await rewriteScriptWithLlm('https://maas.example', 'sk-key', 'demo-llm', baseRewriteInput, async () => {
      synCalls += 1;
      return new Response('{bad', { status: 200 });
    });
    expect(synCalls).toBe(1);
    expect(outSyn.fallbackReason).toContain('Invalid JSON response');

    let toCalls = 0;
    const outTo = await rewriteScriptWithLlm('https://maas.example', 'sk-key', 'demo-llm', baseRewriteInput, async () => {
      toCalls += 1;
      throw Object.assign(new Error('timed out'), { name: 'TimeoutError' });
    });
    expect(toCalls).toBe(1);
    expect(outTo.fallbackReason).toContain('timed out');

    for (const status of [500, 504]) {
      let calls = 0;
      const out = await rewriteScriptWithLlm('https://maas.example', 'sk-key', 'demo-llm', baseRewriteInput, async () => {
        calls += 1;
        return new Response('err', { status });
      });
      expect(calls).toBe(1);
      expect(out.fallbackReason).toContain(String(status));
    }

    // Retry-After: -5 must not be parsed as a past Date returning 0ms backoff
    const timestamps: number[] = [];
    await rewriteScriptWithLlm('https://maas.example', 'sk-key', 'demo-llm', baseRewriteInput, async () => {
      timestamps.push(Date.now());
      return new Response('rate limit', { status: 429, headers: { 'retry-after': '-5' } });
    });
    expect(timestamps).toHaveLength(3);
    expect(timestamps[1]! - timestamps[0]!).toBeGreaterThanOrEqual(150);
    expect(timestamps[2]! - timestamps[1]!).toBeGreaterThanOrEqual(350);
  });

  it('[Batch1] blocks SSRF redirects and non-GET redirects over real loopback HTTP, redacts listGroupedModels errors, bounds bodies/scan, and tightens baseUrl normalization', async () => {
    let secretHits = 0;
    const secretServer = http.createServer((_req, res) => {
      secretHits += 1;
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('INTERNAL_SECRET');
    });
    await new Promise<void>((resolve) => secretServer.listen(0, '127.0.0.1', resolve));
    const secretPort = (secretServer.address() as AddressInfo).port;

    const gatewayServer = http.createServer((req, res) => {
      if (req.url === '/v1/models') {
        res.writeHead(302, { Location: `http://127.0.0.1:${secretPort}/secret` });
        res.end();
        return;
      }
      if (req.url === '/v1/chat/completions') {
        res.writeHead(307, { Location: `http://127.0.0.1:${secretPort}/collect` });
        res.end();
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise<void>((resolve) => gatewayServer.listen(0, '127.0.0.1', resolve));
    const gatewayPort = (gatewayServer.address() as AddressInfo).port;

    try {
      await expect(listGroupedModels(`http://127.0.0.1:${gatewayPort}`, 'sk-top-secret-key')).rejects.toThrow(
        /private or local host/i,
      );
      expect(secretHits).toBe(0);

      const postOut = await rewriteScriptWithLlm(
        `http://127.0.0.1:${gatewayPort}`,
        'sk-top-secret-key',
        'demo-llm',
        baseRewriteInput,
      );
      expect(postOut.fallbackReason).toMatch(/Refusing HTTP 307 redirect on POST/i);
      expect(secretHits).toBe(0);
    } finally {
      secretServer.close();
      gatewayServer.close();
    }

    // listGroupedModels redacts API key leaked inside non-JSON 200 body syntax error
    await expect(
      listGroupedModels(
        'https://maas.example',
        'sk-secret1234567890',
        async () => new Response('sk-secret1234567890', { status: 200 }),
      ),
    ).rejects.not.toThrow(/sk-secret1234567890|sk-secret1/);

    // listGroupedModels rejects >2 MiB response bodies
    await expect(
      listGroupedModels(
        'https://maas.example',
        'sk-key',
        async () => new Response('x'.repeat(2 * 1024 * 1024 + 16), { status: 200 }),
      ),
    ).rejects.toThrow(/maximum allowed size/i);

    // Unclosed '{' flood completes in linear time without blocking the event loop
    const startMs = Date.now();
    const floodOut = await rewriteScriptWithLlm('https://maas.example', 'sk-key', 'demo-llm', baseRewriteInput, async () =>
      new Response(JSON.stringify({ choices: [{ message: { content: '{'.repeat(100_000) } }] }), { status: 200 }),
    );
    expect(floodOut.fallbackReason).toBeTruthy();
    expect(Date.now() - startMs).toBeLessThan(1_000);

    // 200-beat JSON inside surrounding prose parses outer object first without exhausting attempt cap
    const manyBeats = Array.from({ length: 205 }, (_, i) => ({
      index: i,
      startSec: i,
      endSec: i + 1,
      originalText: `原句${i}`,
      newText: `原句${i}`,
      maxChars: 12,
    }));
    const manyBeatsJson = JSON.stringify({
      beats: manyBeats.map((b) => ({ index: b.index, newText: `新句${b.index}` })),
    });
    const manyOut = await rewriteScriptWithLlm(
      'https://maas.example',
      'sk-key',
      'demo-llm',
      { ...baseRewriteInput, beats: manyBeats },
      async () =>
        new Response(JSON.stringify({ choices: [{ message: { content: `Sure:\n${manyBeatsJson}\nDone.` } }] }), {
          status: 200,
        }),
    );
    expect(manyOut.fallbackReason).toBeUndefined();
    expect(manyOut.beats[204]?.newText).toBe('新句204');

    // Leading stray '{' with an unclosed quote does not hide a valid trailing JSON object
    const quoteDesyncOut = await rewriteScriptWithLlm('https://maas.example', 'sk-key', 'demo-llm', baseRewriteInput, async () =>
      new Response(
        JSON.stringify({
          choices: [
            {
              message: {
                content:
                  'Note {draft "x} {"beats":[{"index":0,"newText":"第一句改写"},{"index":1,"newText":"第二句改写"}]}',
              },
            },
          ],
        }),
        { status: 200 },
      ),
    );
    expect(quoteDesyncOut.fallbackReason).toBeUndefined();
    expect(quoteDesyncOut.beats[0]?.newText).toBe('第一句改写');
    expect(quoteDesyncOut.beats[1]?.newText).toBe('第二句改写');

    // Deeply nested non-JSON stays fast with bounded slice budget
    const nestedStart = Date.now();
    const nestedOut = await rewriteScriptWithLlm('https://maas.example', 'sk-key', 'demo-llm', baseRewriteInput, async () =>
      new Response(
        JSON.stringify({ choices: [{ message: { content: `${'{'.repeat(200)}${'x'.repeat(500_000)}${'}'.repeat(200)}` } }] }),
        { status: 200 },
      ),
    );
    expect(nestedOut.fallbackReason).toBeTruthy();
    expect(Date.now() - nestedStart).toBeLessThan(1_000);

    // normalizeMaasBaseUrl rejects bare ? / # and strips double slashes before /v1
    expect(() => normalizeMaasBaseUrl('https://maas.example/v1?')).toThrow(/query parameters or hash/i);
    expect(() => normalizeMaasBaseUrl('https://maas.example/v1#')).toThrow(/query parameters or hash/i);
    expect(normalizeMaasBaseUrl('https://maas.example/foo//v1')).toBe('https://maas.example/foo');
  });

  it('[Batch4] does not strip response_format or retry unrelated 400/422 errors, but retries json-mode errors', async () => {
    for (const [status, detail] of [
      [400, 'invalid model: demo-llm'],
      [400, 'insufficient_quota'],
      [422, 'content moderation rejected'],
    ] as const) {
      let calls = 0;
      const out = await rewriteScriptWithLlm(
        'https://maas.example',
        'sk-key',
        'demo-llm',
        baseRewriteInput,
        async () => {
          calls += 1;
          return new Response(detail, { status });
        },
      );
      expect(calls).toBe(1);
      expect(out.fallbackReason).toContain(detail);
    }

    for (const detail of ['structured output is not supported', 'json mode unavailable']) {
      const bodies: Array<Record<string, unknown>> = [];
      const out = await rewriteScriptWithLlm(
        'https://maas.example',
        'sk-key',
        'demo-llm',
        baseRewriteInput,
        async (_input, init) => {
          bodies.push(JSON.parse(String(init?.body ?? '{}')) as Record<string, unknown>);
          if (bodies.length === 1) return new Response(detail, { status: 400 });
          return new Response(
            JSON.stringify({
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      beats: [
                        { index: 0, newText: '第一句成功' },
                        { index: 1, newText: '第二句成功' },
                      ],
                    }),
                  },
                },
              ],
            }),
            { status: 200 },
          );
        },
      );
      expect(bodies).toHaveLength(2);
      expect(bodies[0]?.response_format).toEqual({ type: 'json_object' });
      expect(bodies[1]?.response_format).toBeUndefined();
      expect(out.fallbackReason).toBeUndefined();
    }
  });

  it('[S00] honors singular output_modality, excludes utility models, and populates capability metadata', () => {
    const grouped = classifyModels([
      {
        id: 'vendor/llm-vision',
        output_modality: 'text',
        input_modality: 'text,image,video,audio',
        modalities: ['text', 'image', 'video', 'audio'],
        supports_json_mode: false,
        supports_real_person_assets: false,
        pricing_unit: 'token',
      },
      {
        id: 'vendor/video-gen',
        output_modality: 'video',
        input_modality: 'text,image,video,audio',
        modalities: ['text', 'image', 'video', 'audio'],
        supports_real_person_assets: true,
        pricing_unit: 'video_second',
        pricing_tiers: { '480P': {}, '768P': {} },
      },
      {
        id: 'vendor/image-gen',
        output_modality: 'image',
        input_modality: 'text,image',
        modalities: ['text', 'image'],
        pricing_unit: 'image',
      },
      {
        id: 'vendor/tts-clone',
        output_modality: 'audio',
        input_modality: 'text,audio',
        modalities: ['text', 'audio'],
        pricing_unit: 'character',
      },
      { id: 'vendor/mesh-3d', output_modality: '3d', modalities: ['text', 'image'] },
      { id: 'vendor/embed-v4', output_modality: 'embedding', modalities: ['text'] },
      { id: 'vendor/text-rerank', output_modality: 'rerank', modalities: ['text'] },
      { id: 'vendor/asr-flash', output_modality: 'text', modalities: ['audio'] },
      { id: 'vendor/vl-ocr', output_modality: 'text', modalities: ['image', 'text'] },
      { id: 'vendor/ocr-html', output_modality: 'text', modalities: ['text'] },
      { id: 'vendor/video-vsr', output_modality: 'video', modalities: ['video'] },
      { id: 'vendor/lip-sync-1.6', output_modality: 'video', modalities: ['video', 'audio'] },
    ]);

    expect(grouped.llm).toEqual(['vendor/llm-vision']);
    expect(grouped.video).toEqual(['vendor/video-gen']);
    expect(grouped.image).toEqual(['vendor/image-gen']);
    expect(grouped.tts).toEqual(['vendor/tts-clone']);
    expect(grouped.meta?.['vendor/llm-vision']?.supportsJsonMode).toBe(false);
    expect(grouped.meta?.['vendor/video-gen']).toMatchObject({
      supportsRealPersonAssets: true,
      pricingUnit: 'video_second',
      resolutions: ['480P', '768P'],
    });
    expect(grouped.meta?.['vendor/tts-clone']?.pricingUnit).toBe('character');
  });

  it('[S00] prices TTS character unit and reads nested price_model.currency for multi-segment plans', async () => {
    const fetchMock: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith('/vid-sec')) {
        return new Response(
          JSON.stringify({
            data: {
              pricing_unit: 'video_second',
              unit_price: '0.2',
              price_model: { currency: 'CNY' },
              pricing_tiers: { '480P': { unit_price: '0.2', cny_per_sec: 0.2 } },
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/tts-char')) {
        return new Response(
          JSON.stringify({
            data: {
              pricing_unit: 'character',
              unit_price: '0.0001',
              price_model: { currency: 'CNY' },
            },
          }),
          { status: 200 },
        );
      }
      if (url.endsWith('/img-one')) {
        return new Response(
          JSON.stringify({
            data: {
              pricing_unit: 'image',
              image_price: '0.075',
              price_model: { currency: 'CNY' },
            },
          }),
          { status: 200 },
        );
      }
      return new Response('{}', { status: 404 });
    };

    const est = await estimateProductionCost(
      'https://maas.example',
      'sk-key',
      { llm: 'l', image: 'img-one', video: 'vid-sec', videoResolution: '480P', tts: 'tts-char' },
      [
        { id: 'host-seg-01', kind: 'host_talk', seconds: 10, aspect: '9:16', prompt: 'h1' },
        { id: 'host-seg-02', kind: 'host_talk', seconds: 10, aspect: '9:16', prompt: 'h2' },
        { id: 'cutaway-01', kind: 'broll', mode: 'cutaway', seconds: 4, aspect: '9:16', prompt: 'c1', splitStartSec: 2, splitEndSec: 5 },
      ],
      'clone_narration',
      100,
      fetchMock,
      undefined,
      { includeAnchorImage: true },
    );

    expect(est.currency).toBe('CNY');
    expect(est.items.map((i) => i.label)).toEqual(['人物定妆照', '主口播 第 1 段', '主口播 第 2 段', '切镜 B-roll #1', '声音克隆旁白']);
    expect(est.items[0]?.estimatedCny).toBe(0.07);
    expect(est.items[4]?.estimatedCny).toBe(0.01);
    expect(est.totalCny).toBe(4.88);
  });

  it('[R1] still applies primaryTokens exclusions when output_modalities is present', () => {
    const grouped = classifyModels([
      { id: 'vendor/speech-reader-v2', output_modalities: ['text'], task: 'speech-to-text' },
      { id: 'vendor/safe-checker', output_modality: 'text', category: 'moderation' },
    ]);
    expect(grouped.llm).toEqual([]);
    expect(grouped.tts).toEqual([]);
  });

  it('[R1] parses isDefault strictly without label-map or negated-tag false positives and honors explicit false', () => {
    const grouped = classifyModels([
      { id: 'provider/a-tier-default', output_modality: 'video', labels: { tier: 'default' } },
      { id: 'provider/b-label-disabled', output_modality: 'video', labels: { default: 'disabled' } },
      { id: 'provider/c-not-recommended', output_modality: 'video', tags: ['not recommended'] },
      { id: 'provider/d-explicit-false', output_modality: 'video', is_default: false, tags: ['recommended'] },
      { id: 'provider/e-label-bool-true', output_modality: 'video', labels: { default: true } },
      { id: 'provider/f-tag-recommended', output_modality: 'video', tags: ['video', 'recommended'] },
      { id: 'provider/g-tag-csv', output_modality: 'video', tags: 'general, default' },
    ]);
    expect(grouped.meta?.['provider/a-tier-default']?.isDefault).toBeUndefined();
    expect(grouped.meta?.['provider/b-label-disabled']?.isDefault).toBeUndefined();
    expect(grouped.meta?.['provider/c-not-recommended']?.isDefault).toBeUndefined();
    expect(grouped.meta?.['provider/d-explicit-false']?.isDefault).toBeUndefined();
    expect(grouped.meta?.['provider/e-label-bool-true']?.isDefault).toBe(true);
    expect(grouped.meta?.['provider/f-tag-recommended']?.isDefault).toBe(true);
    expect(grouped.meta?.['provider/g-tag-csv']?.isDefault).toBe(true);
  });

  it('[R1] guards supports_video_edit against utility/excluded IDs while preserving explicit generation signal over secondary tags', () => {
    const grouped = classifyModels([
      { id: 'vendor/lip-sync-1.6', supports_video_edit: true },
      { id: 'vendor/video-upscaler', supports_video_edit: true },
      { id: 'vendor/video-vsr', supports_video_edit: true },
      { id: 'vendor/opaque-edit', supports_video_edit: true, tags: ['upscale'] },
      { id: 'vendor/opaque-primary-upscale', supports_video_edit: true, type: 'upscale' },
    ]);
    expect(grouped.video).toEqual(['vendor/opaque-edit']);
  });
});
