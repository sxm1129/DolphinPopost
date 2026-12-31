import { describe, expect, it } from 'vitest';
import * as maasCatalog from '../maas-catalog.ts';
import * as maasClient from '../maas-client.ts';
import * as maasHttp from '../maas-http.ts';
import * as maasPricing from '../maas-pricing.ts';
import * as maasRewrite from '../maas-rewrite.ts';

describe('maas-client split module parity & exported helpers', () => {
  it('re-exports identical public references from maas-client.ts', () => {
    expect(maasClient.redactSecret).toBe(maasHttp.redactSecret);
    expect(maasClient.normalizeMaasBaseUrl).toBe(maasHttp.normalizeMaasBaseUrl);
    expect(maasClient.readResponseTextLimited).toBe(maasHttp.readResponseTextLimited);

    expect(maasClient.classifyModels).toBe(maasCatalog.classifyModels);
    expect(maasClient.listGroupedModels).toBe(maasCatalog.listGroupedModels);

    expect(maasClient.estimateProductionCost).toBe(maasPricing.estimateProductionCost);

    expect(maasClient.WIDE_CHAR_RE).toBe(maasRewrite.WIDE_CHAR_RE);
    expect(maasClient.unmarkCaptionText).toBe(maasRewrite.unmarkCaptionText);
    expect(maasClient.captionUsageOf).toBe(maasRewrite.captionUsageOf);
    expect(maasClient.countTtsChars).toBe(maasRewrite.countTtsChars);
    expect(maasClient.normalizeLanguageTag).toBe(maasRewrite.normalizeLanguageTag);
    expect(maasClient.detectScriptLanguage).toBe(maasRewrite.detectScriptLanguage);
    expect(maasClient.rewriteScriptWithLlm).toBe(maasRewrite.rewriteScriptWithLlm);
  });

  it('keeps maas-http helper contracts intact', async () => {
    expect(maasHttp.MAX_JSON_BYTES).toBe(2 * 1024 * 1024);
    expect(maasHttp.normalizeMaasBaseUrl('https://api.example.com/v1/')).toBe('https://api.example.com');
    expect(maasHttp.redactSecret('token=abc%2F123', 'abc/123')).toBe('token=[REDACTED]');
    expect(maasHttp.isPreConnectNetworkError({ code: 'ECONNREFUSED' })).toBe(true);
    expect(maasHttp.isPreConnectNetworkError({ name: 'TimeoutError', code: 'ECONNREFUSED' })).toBe(false);
    expect(maasHttp.createCancelledError().name).toBe('AbortError');

    const okRes = new Response('hello', { headers: { 'content-length': '5' } });
    expect(await maasHttp.readResponseTextLimited(okRes, 10)).toBe('hello');
    const bigRes = new Response('01234567890', { headers: { 'content-length': '11' } });
    await expect(maasHttp.readResponseTextLimited(bigRes, 10)).rejects.toThrow(/maximum allowed size/);
  });

  it('keeps maas-pricing parsePositiveNumber and maas-rewrite text helpers intact', () => {
    expect(maasPricing.parsePositiveNumber(1.5)).toBe(1.5);
    expect(maasPricing.parsePositiveNumber(' 0.25 ')).toBe(0.25);
    expect(maasPricing.parsePositiveNumber(0)).toBeNull();
    expect(maasPricing.parsePositiveNumber(-2)).toBeNull();
    expect(maasPricing.parsePositiveNumber('abc')).toBeNull();

    expect(maasRewrite.unmarkCaptionText('你好*重点*世界')).toBe('你好重点世界');
    expect(maasRewrite.countTtsChars('你好*重点*世界')).toBe(6);
    expect(maasRewrite.captionUsageOf('你好ab', { cjk: 4, latin: 4 })).toBeCloseTo(1, 9);
    expect(maasRewrite.normalizeLanguageTag('zh-CN')).toBe('zh');
    expect(maasRewrite.detectScriptLanguage(undefined, [{ originalText: 'こんにちは', newText: '' }])).toBe('ja');
  });

  it('keeps maas-catalog classification working directly', () => {
    const grouped = maasCatalog.classifyModels([
      { id: 'demo/opaque-vid', task: 'video_edit', max_duration_sec: '15' },
      { id: 'demo/opaque-img', category: 'text-to-image' },
    ]);
    expect(grouped.video).toEqual(['demo/opaque-vid']);
    expect(grouped.image).toEqual(['demo/opaque-img']);
    expect(grouped.meta?.['demo/opaque-vid']?.maxDurationSec).toBe(15);
  });
});
