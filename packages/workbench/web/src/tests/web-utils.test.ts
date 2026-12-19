import { describe, expect, it } from 'vitest';
import {
  buildModelOptions,
  formatEstimatePrice,
  isSafeHttpUrl,
  normalizeModelPickerState,
  withCacheBuster,
  type BeatWithMeta,
} from '../api.ts';
import { getBeatCapacityStatus } from '../components/Step2ReviewPlan.tsx';

function makeBeat(overrides: Partial<BeatWithMeta>): BeatWithMeta {
  return {
    index: 0,
    startSec: 0,
    endSec: 2,
    originalText: '原文',
    newText: '',
    ...overrides,
  };
}

describe('withCacheBuster', () => {
  it('returns undefined for empty or nullish URLs', () => {
    expect(withCacheBuster(undefined, '1')).toBeUndefined();
    expect(withCacheBuster(null, '1')).toBeUndefined();
    expect(withCacheBuster('', '1')).toBeUndefined();
  });

  it('returns the original URL when version is empty', () => {
    expect(withCacheBuster('/api/jobs/1/file?a=1#top', null)).toBe('/api/jobs/1/file?a=1#top');
    expect(withCacheBuster('/api/jobs/1/file', '')).toBe('/api/jobs/1/file');
  });

  it('appends or replaces version query parameter while preserving other params', () => {
    expect(withCacheBuster('/media/out.mp4', 'v1')).toBe('/media/out.mp4?v=v1');
    expect(withCacheBuster('/media/out.mp4?foo=bar&v=old', 'new')).toBe('/media/out.mp4?foo=bar&v=new');
  });

  it('keeps URL #fragment after the query string', () => {
    expect(withCacheBuster('/studio#editor', '2')).toBe('/studio?v=2#editor');
    expect(withCacheBuster('/studio?tab=timeline&v=1#shot-2', '3')).toBe('/studio?tab=timeline&v=3#shot-2');
  });

  it('handles multiple ? characters without dropping later content', () => {
    expect(withCacheBuster('/media?redirect=/a?b=1#end', '4')).toBe('/media?redirect=%2Fa%3Fb%3D1&v=4#end');
  });
});

describe('buildModelOptions', () => {
  it('places trimmed primary models first and deduplicates against all', () => {
    expect(
      buildModelOptions(
        ['  model-a  ', '', 'model-b', 'model-a'],
        ['model-b', 'model-c', '   ', 'model-d', 'model-c'],
      ),
    ).toEqual(['model-a', 'model-b', 'model-c', 'model-d']);
  });

  it('handles empty arrays cleanly', () => {
    expect(buildModelOptions([], [])).toEqual([]);
  });
});

describe('getBeatCapacityStatus', () => {
  it('calculates dual capacity for mixed CJK and ASCII at boundary and over limit', () => {
    // 2/4 CJK (0.5) + 4/8 ASCII (0.5) = 1.0 (not over)
    const exact = getBeatCapacityStatus(makeBeat({ newText: '你好ABCD', maxCjk: 4, maxLatin: 8 }));
    expect(exact.charCount).toBe(6);
    expect(exact.isOver).toBe(false);
    expect(exact.summary).toContain('占宽 100%');

    // 2/4 CJK (0.5) + 5/8 ASCII (0.625) = 1.125 (over)
    const over = getBeatCapacityStatus(makeBeat({ newText: '你好ABCDE', maxCjk: 4, maxLatin: 8 }));
    expect(over.charCount).toBe(7);
    expect(over.isOver).toBe(true);
    expect(over.summary).toContain('已超容');
  });

  it('strips paired *marks* from visible count while retaining unpaired marks', () => {
    const paired = getBeatCapacityStatus(makeBeat({ newText: '*重点*文案', maxCjk: 4, maxLatin: 8 }));
    expect(paired.charCount).toBe(4);
    expect(paired.isOver).toBe(false);

    const pairedDouble = getBeatCapacityStatus(makeBeat({ newText: '**加粗**', maxCjk: 2, maxLatin: 4 }));
    expect(pairedDouble.charCount).toBe(2);
    expect(pairedDouble.isOver).toBe(false);

    const unpairedOnly = getBeatCapacityStatus(makeBeat({ newText: '*未闭合', maxCjk: 4, maxLatin: 8 }));
    expect(unpairedOnly.charCount).toBe(4);
    // 3/4 (0.75) + 1/8 (0.125) = 0.875
    expect(unpairedOnly.isOver).toBe(false);

    const mixedMarks = getBeatCapacityStatus(makeBeat({ newText: '*重点*和*未闭合', maxCjk: 6, maxLatin: 12 }));
    // "重点和*未闭合" -> 6 CJK + 1 '*'
    expect(mixedMarks.charCount).toBe(7);
    expect(mixedMarks.isOver).toBe(true);
  });

  it('falls back to maxChars when dual limits are absent and reports plain count when unlimited', () => {
    const within = getBeatCapacityStatus(makeBeat({ newText: '四字文案', maxChars: 4 }));
    expect(within).toEqual({ charCount: 4, isOver: false, summary: '4 / 4 字' });

    const exceeded = getBeatCapacityStatus(makeBeat({ newText: '五个字文案', maxChars: 4 }));
    expect(exceeded).toEqual({ charCount: 5, isOver: true, summary: '5 / 4 字（超出 1 字）' });

    const unlimited = getBeatCapacityStatus(makeBeat({ newText: '任意长度' }));
    expect(unlimited).toEqual({ charCount: 4, isOver: false, summary: '4 字' });
  });

  it('treats empty caption as non-overflowing even with positive limits', () => {
    const empty = getBeatCapacityStatus(makeBeat({ newText: '   ', maxCjk: 4, maxLatin: 8 }));
    expect(empty.charCount).toBe(0);
    expect(empty.isOver).toBe(false);
  });
});

describe('formatEstimatePrice / isSafeHttpUrl / normalizeModelPickerState edge cases', () => {
  it('handles whitespace in URLs, currencies, and option matching', () => {
    expect(isSafeHttpUrl('  HTTPS://example.com/a  ')).toBe(true);
    expect(formatEstimatePrice(0, ' CNY ')).toBe('¥0.00');
    expect(formatEstimatePrice(1.2, '   ')).toBe('1.20 (币种未知)');
    expect(normalizeModelPickerState(['model-a'], ' model-a ').hasCurrentInOptions).toBe(true);
  });
});
