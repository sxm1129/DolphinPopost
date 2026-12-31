import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { countScripts, findChromium, highlightColour, markSpans, unmark, usageOf } from 'popost';
import { detectChrome } from '../config.ts';
import { WIDE_CHAR_RE, captionUsageOf, countTtsChars, unmarkCaptionText } from '../maas-client.ts';

const tempDirs: string[] = [];
const makeTempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), 'wb-video-core-parity-'));
  tempDirs.push(dir);
  return dir;
};

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

const SAMPLE_LINES = [
  '',
  '   ',
  '普通中文字幕没有高亮',
  '今天 *重点词* 必须看',
  '  **双星强调** 也能识别  ',
  '多个 *第一处* 和 *第二处* 高亮',
  '不成对的星号 *保留',
  '三个星号 *A* 和 *B',
  '  * 前后空格 *  ',
  'mixed AI 带货 *10x* ROI 🚀',
  '😀 *emoji 🎉 mark* end',
  '𠀀扩展汉字测试',
  'Full-width，。！？：；（）',
  '한국어 가나다 あいうえお',
  '   *   *   ',
  'Hello *world*!',
];

describe('popost <-> workbench pure-function parity', () => {
  it('unmark matches unmarkCaptionText and exposes exact codepoint marks and span helpers', () => {
    for (const line of SAMPLE_LINES) {
      const marked = unmark(line);
      expect(marked.text).toBe(unmarkCaptionText(line));
      expect(countTtsChars(line)).toBe(Array.from(marked.text).length);
      const len = Array.from(marked.text).length;
      for (const [from, to] of marked.marks) {
        expect(from).toBeGreaterThanOrEqual(0);
        expect(to).toBeGreaterThan(from);
        expect(to).toBeLessThanOrEqual(len);
      }
    }

    const sample = unmark('今天 *重点* 看看');
    expect(sample).toEqual({ text: '今天 重点 看看', marks: [[3, 5]] });
    expect(markSpans(sample.marks, '#ffd84a')).toEqual([{ from: 3, to: 5, color: '#ffd84a' }]);
    expect(highlightColour({ highlight: { color: '#00ffaa' } } as never, '#ffffff')).toBe('#00ffaa');
    expect(highlightColour(undefined, '#ffd84a')).toBe('#ffffff');

    const emoji = unmark('😀 *hi*!');
    expect(emoji).toEqual({ text: '😀 hi!', marks: [[2, 4]] });
  });

  it('countScripts matches Workbench WIDE_CHAR_RE counting across scripts and symbols', () => {
    for (const line of SAMPLE_LINES) {
      const trimmed = line.trim();
      const chars = Array.from(trimmed);
      let expectedWide = 0;
      for (const ch of chars) {
        if (WIDE_CHAR_RE.test(ch)) expectedWide += 1;
      }
      expect(countScripts(line)).toEqual({
        wide: expectedWide,
        narrow: chars.length - expectedWide,
      });
    }
  });

  it('usageOf matches captionUsageOf for CJK, Latin, mixed, and zero-cap lines', () => {
    const caps = [
      { cjk: 10, latin: 20 },
      { cjk: 1, latin: 1 },
      { cjk: 12, latin: 32 },
      { cjk: 0, latin: 10 },
      { cjk: 10, latin: 0 },
    ];
    for (const line of SAMPLE_LINES) {
      const clean = unmark(line).text;
      for (const cap of caps) {
        expect(usageOf(clean, cap)).toBe(captionUsageOf(line, cap));
      }
    }
  });

  it('findChromium matches detectChrome on explicit POPOST_CHROME and PLAYWRIGHT_CHROMIUM semantics', () => {
    const dir = makeTempDir();
    const fakeChrome = join(dir, 'chrome-bin');
    const fakePw = join(dir, 'pw-bin');
    const missing = join(dir, 'does-not-exist');
    writeFileSync(fakeChrome, '');
    writeFileSync(fakePw, '');

    const cases: Array<Record<string, string | undefined>> = [
      { POPOST_CHROME: fakeChrome },
      { POPOST_CHROME: `  ${fakeChrome}  ` },
      { POPOST_CHROME: missing },
      { POPOST_CHROME: missing, PLAYWRIGHT_CHROMIUM: fakePw },
      { POPOST_CHROME: '   ', PLAYWRIGHT_CHROMIUM: fakePw },
      { POPOST_CHROME: ' \t ', PLAYWRIGHT_CHROMIUM: missing },
      { PLAYWRIGHT_CHROMIUM: `  ${fakePw}  ` },
      { PLAYWRIGHT_CHROMIUM: missing },
    ];

    for (const env of cases) {
      const expected = detectChrome(env, homedir(), []);
      expect(findChromium(env) !== null).toBe(expected);
      if (env.POPOST_CHROME?.trim() === fakeChrome) {
        expect(findChromium(env)).toBe(fakeChrome);
      } else if (!env.POPOST_CHROME?.trim() && env.PLAYWRIGHT_CHROMIUM?.trim() === fakePw) {
        expect(findChromium(env)).toBe(fakePw);
      } else if (expected === false) {
        expect(findChromium(env)).toBeNull();
      }
    }

    // Whitespace-only explicit env vars fall back to system/cache discovery.
    // Note: findChromium checks system browsers and homedir() before LOCALAPPDATA; isolated LOCALAPPDATA
    // cache-path matching without system browsers is covered in skills/popost/tests/render-browser-fallback.test.ts.
    const localAppData = join(dir, 'local-app-data');
    const winBin = join(localAppData, 'ms-playwright/chromium-1200/chrome-win64/chrome.exe');
    const emptyHome = join(dir, 'empty-home');
    mkdirSync(dirname(winBin), { recursive: true });
    mkdirSync(emptyHome, { recursive: true });
    writeFileSync(winBin, '');

    const localEnv = { POPOST_CHROME: '   ', PLAYWRIGHT_CHROMIUM: '  ', LOCALAPPDATA: localAppData };
    expect(detectChrome(localEnv, emptyHome, [])).toBe(true);
    if (detectChrome({ POPOST_CHROME: '   ', PLAYWRIGHT_CHROMIUM: '  ' }, homedir())) {
      expect(findChromium(localEnv)).not.toBeNull();
    } else {
      expect(findChromium(localEnv)).toBe(winBin);
    }
  });
});
