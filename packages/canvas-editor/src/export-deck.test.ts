import { describe, expect, it } from 'vitest';
import { makeStaticHtml, STATIC_CSP } from './app/static-html';
import { prepareLocalStageHtml } from './export-deck';

describe('prepareLocalStageHtml', () => {
  it('replaces STATIC_CSP injected by makeStaticHtml with a single local export CSP allowing style-src self', () => {
    const input = makeStaticHtml(
      '<!DOCTYPE html><html><head><link rel="stylesheet" href="../css/custom.css"></head><body><div class="slide">Hi</div></body></html>',
    );
    expect(input).toContain(STATIC_CSP);

    const staged = prepareLocalStageHtml(input, 'http://127.0.0.1:4173');
    const cspMatches = staged.match(/http-equiv="Content-Security-Policy"/gi) ?? [];
    expect(cspMatches).toHaveLength(1);
    expect(staged).toContain('data-pp-export-csp="1"');
    expect(staged).toContain("style-src 'self' 'unsafe-inline'");
    expect(staged).not.toContain(STATIC_CSP);
    expect(staged).toContain('<base href="http://127.0.0.1:4173/pages/">');
    expect(staged).toContain('href="../css/custom.css"');
  });

  it('preserves DOCTYPE before html/head even when input omits <head>', () => {
    const staged = prepareLocalStageHtml(
      '<!DOCTYPE html><div class="slide">No head</div>',
      'http://127.0.0.1:4173',
    );
    expect(staged.startsWith('<!DOCTYPE html>\n<html><head>')).toBe(true);
    expect(staged).toContain('<base href="http://127.0.0.1:4173/pages/">');
    expect(staged).toContain('data-pp-export-csp="1"');
  });
});
