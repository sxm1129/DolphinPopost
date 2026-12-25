import { expect, it } from 'vitest';
import { directorChoices, visionModels } from '../../shared/director-models.ts';
import { classifyModels } from '../maas-client.ts';

const video = { output_modality: 'video', input_modalities: ['video', 'image'], status: 'active',
  supports_real_person_assets: false, pricing_tiers: { '480p': {}, '720p': {} } };
const success = { model: 'prior', seconds: 6, aspect: '9:16', resolution: '720P',
  completedAt: '2026-11-01T00:00:00Z' };

it('prefers platform-declared default video model, then matching generation history and declared edit capability', () => {
  const catalog = classifyModels([
    { id: 'test/video-pro', ...video }, { id: 'test/video-default', ...video, is_default: true },
    { id: 'prior', ...video }, { id: 'editor', ...video, supports_video_edit: true },
  ]);
  catalog.editHistory = [success];
  expect(directorChoices(catalog,6)[1]?.id).toBe('editor');
  expect(directorChoices(catalog,6,'9:16',{video:'editor',videoResolution:'480P'})[0])
    .toMatchObject({id:'editor',size:'480P'});
  const choices = directorChoices(catalog, 6, '9:16');
  expect(choices.map(c => c.id)).toEqual(['test/video-default', 'prior', 'editor', 'test/video-pro']);
  expect(choices[0]).toMatchObject({ size: '720P', reason: expect.stringMatching(/平台默认.*预检/) });
  expect(choices[1]?.reason).toMatch(/生成.*质检/);
  for (const delta of [{ seconds: 7 }, { aspect: '16:9' }, { model: 'removed' }, { resolution: '1080P' }]) {
    expect(directorChoices({ ...catalog, editHistory: [{ ...success, ...delta }] }, 6, '9:16')[1]?.id)
      .toBe('editor');
  }
});

it('selects supported sizes within the duration range and never revives incompatible models', () => {
  const catalog = classifyModels([
    { id: 'video-default', ...video, is_default: true, max_duration_sec: 5 },
    { id: 'prior', ...video, supports_video_edit: false },
    { id: 'hd', ...video, supported_resolutions: ['1080p'], min_duration_sec: 6 },
    { id: 'sd', ...video, pricing_tiers: { '480p': {} }, max_duration_sec: 6 },
    { id: 'unsupported', ...video, supported_resolutions: ['4k'] },
    { id: 'later', ...video, min_duration_sec: 7 },
    { id: 'unknown', ...video, status: undefined },
    { id: 'down', ...video, available: false },
    { id: 'image-only', ...video, input_modalities: ['image'] },
    { id: 'no-image', ...video, supports_vision: false },
    { id: 'unknown-input', ...video, input_modalities: undefined },
  ]);
  catalog.editHistory = [success];
  expect(directorChoices(catalog, 6).map(c => [c.id, c.size])).toEqual([['hd', '1080P'], ['sd', '480P']]);
  expect(directorChoices(catalog, NaN)).toEqual([]);
});

it('only prioritizes an available text LLM with confirmed image input and JSON mode', () => {
  const llm = { output_modality: 'text', input_modalities: ['text', 'image'], supports_json_mode: true,
    available: true };
  const catalog = classifyModels([
    { id: 'a', ...llm }, { id: 'b', ...llm, input_modalities: undefined, supports_vision: true },
    { id: 'conflict', ...llm, supports_vision: false },
    { id: 'text-only', ...llm, input_modalities: ['text'], supports_vision: true },
    { id: 'unavailable', ...llm, status: 'offline' },
    { id: 'unknown', ...llm, available: undefined },
    { id: 'unknown-output', ...llm, output_modality: undefined, type: 'llm' },
    { id: 'no-json', ...llm, supports_json_mode: undefined },
    { id: 'still', ...llm, output_modality: 'image' },
  ]);
  expect(visionModels(catalog, 'b')).toEqual(['b', 'a']);
  expect(visionModels(catalog, 'conflict')).toEqual(['a', 'b']);
});
