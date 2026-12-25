// @vitest-environment happy-dom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { DirectorReview } from '../components/DirectorPlan.tsx';
import type { DirectorScene, JobAsset } from '../../../shared/types.ts';

it('seeks to a measured event on the trimmed preview and leaves the next scene alone', () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const container = document.createElement('div');
  const root = createRoot(container);
  const clip: JobAsset = { id:'r', url:'/trim', filename:'a.mp4', mime:'video/mp4', role:'ref_video',
    createdAt:'', relPath:'a', jobId:'1', sizeBytes:1 };
  const scene: DirectorScene = { startSec:0, endSec:2, sampleSec:.1, action:'', preserve:'', risk:'',
    keyframes:[{ atSec:.1, reason:'anchor' }, { atSec:1.63, reason:'motion' }] };
  try {
    act(() => root.render(createElement(DirectorReview, {
      plan:{mode:'local',summary:'',scenes:[scene,{ ...scene,startSec:2,endSec:4,sampleSec:3,keyframes:undefined }]},
      clip, track:{ label:0, points:[{ t:.1,box:[0,0,.5,.5],others:[] },{ t:1.63,box:[.5,0,.5,.5],others:[] }] },
    })));
    const btn = [...container.querySelectorAll('button')].find(b => b.textContent?.includes('1.63'));
    expect(btn?.textContent).toContain('快动');
    act(() => btn!.click());
    const players = container.querySelectorAll('video');
    act(() => players.forEach(p => p.dispatchEvent(new Event('loadedmetadata'))));
    expect(Array.from(players, p => p.currentTime)).toEqual([1.63,3]);
    expect(container.querySelector('i')?.style.left).toBe('50%');
    expect(container.querySelector('[aria-pressed=true]')?.textContent).toContain('1.63');
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});
