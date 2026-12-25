import { expect, it } from 'vitest';
import { assessPortraitModel, rankPortraitModels } from '../../shared/portrait-model.ts';
import { classifyModels, listGroupedModels } from '../maas-client.ts';

const entry = { output_modality: 'video', input_modality: 'text,image,video,audio',
  supports_video: true, supports_vision: true, supports_real_person_assets: true,
  availability: 'available', status: 'active', pricing_tiers: { '480P': {}, '720P': {} } };

it('ranks explicit edits over candidates without treating model IDs or price tiers as proof', async () => {
  const catalog = await listGroupedModels('https://example.invalid','fixture',async url => {
    expect(String(url)).toMatch(/\/v1\/models$/);
    return Response.json({ data: [
      { id: 'a', ...entry, task: 'video_edit', max_duration_sec: 15 },
      { id: 'b', ...entry, capabilities: { video_edit: true } },
      { id: 'c', ...entry, capabilities: {}, pricing_tiers: { '480P': {} } },
      { id: 'd', ...entry, supports_real_person_assets: false },
      { id: 'e', ...entry, supports_real_person_assets: undefined },
      { id: 'f', ...entry },
    ] });
  });
  expect(rankPortraitModels(catalog, 'b', '720P', 15).map(x => [x.id,x.status])).toEqual([
    ['b','edit'],['a','edit'],['f','candidate'],['c','candidate'],['e','unknown'],['d','blocked'],
  ]);
  expect(rankPortraitModels(catalog, 'private', '720P', 15)).toContainEqual(
    expect.objectContaining({ id: 'private', status: 'unknown' }));
  expect(assessPortraitModel(undefined, '720P', 15).status).toBe('unknown');
});

it.each([
  { input_modality: 'text,image' }, { input_modality: 'text,video' },
  { supports_video: false }, { supports_vision: false }, { supports_real_person_assets: false },
  { status: 'inactive' }, { availability: 'unavailable' }, { output_modality: 'text' },
  { supports_video_edit: false }, { max_duration_sec: 14 }, { min_duration_sec: 16 },
  { capabilities: { video_edit: false } }, { supported_resolutions: ['480P'] },
])('rejects explicit conflicting capability %j', delta => {
  const catalog = classifyModels([{ id: 'a', ...entry, ...delta }]);
  expect(assessPortraitModel(catalog.meta?.a, '720P', 15).status).toBe('blocked');
});

it('checks nested and plural outputs even for a previously selected analysis model', () => {
  const all = classifyModels([
    { ...entry, id: 'analysis', output_modality: undefined, architecture: { modality: 'video+image->text' } },
    { ...entry, id: 'still', output_modality: undefined, modalities: { output: ['images'] } },
    { ...entry, id: 'editor', output_modality: 'videos', task: 'video_edit' },
    { ...entry, id: 'no-reference', input_modality: undefined, architecture: { modality: 'image->video' } },
  ]);
  for (const id of ['analysis', 'still', 'no-reference']) {
    expect(rankPortraitModels(all, id, '720P', 15).find(row => row.id === id)?.status).toBe('blocked');
  }
  expect(assessPortraitModel(all.meta?.editor, '720P', 15).status).toBe('edit');
});
