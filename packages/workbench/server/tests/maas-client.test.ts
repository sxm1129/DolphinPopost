import { describe, expect, it } from 'vitest';
import {
  classifyModels,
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

  it('does NOT retry on HTTP 401 or 429 and returns explicit fallbackReason', async () => {
    for (const status of [401, 429]) {
      let calls = 0;
      const mockFetch: typeof fetch = async () => {
        calls += 1;
        return new Response(`error ${status}`, { status });
      };
      const out = await rewriteScriptWithLlm('https://maas.example', 'sk-key', 'demo-llm', baseRewriteInput, mockFetch);
      expect(calls).toBe(1);
      expect(out.fallbackReason).toContain(String(status));
      expect(out.beats[0]?.newText).toBe(baseRewriteInput.beats[0]?.originalText);
    }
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
      'demo/whisper-stt',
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
});
