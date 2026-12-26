import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { expect, it, vi } from 'vitest';
import { ConfigStore } from '../config.ts';
import { checkEditProfile, editWireBody } from '../edit-contract.ts';
import { editHistory, rememberEdit } from '../edit-history.ts';

const body = { model:'demo', duration:15, resolution:'720P', ratio:'16:9', generate_audio:false, prompt:'edit',
  reference_images:['target'], reference_videos:['clip'] };
const profile = { model_name:'demo', profile_revision:'a', scenarios:[], parameters:{} };
it('checks exact model, ranges, accepted fields and media limits even on empty scenario lists', () => {
  expect(checkEditProfile(profile,body,25)).toContain('尚无已验证');
  for (const invalid of [
    { model_name:'other' }, { profile_revision:'' }, { scenarios:[{ required_fields:['first_frame_image'] }] },
    { parameters:{duration:{ maximum:14 }} }, { parameters:{resolution:{enum:['480P']}} },
    { media_limits:{max_video_seconds:14} }, { media_limits:{max_images:0} }, { media_limits:{max_image_bytes:24} },
    { media_limits:{max_video_bytes:99} },
  ]) expect(() => checkEditProfile({...profile,...invalid},body,25,100)).toThrow();
  const scenario = { required_fields:['reference_videos','reference_images'] };
  expect(checkEditProfile({...profile,scenarios:[scenario]},body,25,100)).toBeUndefined();
});

it('encodes the exact image, video and audio choice and isolates confirmed successes by provider credentials', () => {
  const home = mkdtempSync(join(tmpdir(),'wb-edit-success-'));
  try {
    const cfg = new ConfigStore({ workbenchHome:home, env:{ HOME:home, MAAS_API_KEY:'unit', MAAS_BASE_URL:'https://example.invalid' } }).getResolved();
    const img = join(home,'target.jpg'), video = join(home,'video.mp4');
    writeFileSync(img,'a');
    writeFileSync(video,'b');
    expect(editWireBody(body.model,body.resolution,{prompt:body.prompt,seconds:15,aspect:body.ratio,
      audio:false,images:[img],videos:[video]})).toEqual({...body,reference_videos:['data:video/mp4;base64,Yg=='],
        reference_images:['data:image/jpeg;base64,YQ==']});
    const encode = () => editWireBody(body.model,body.resolution,{prompt:body.prompt,seconds:15,aspect:body.ratio,
      audio:false,images:[img],videos:[video]});
    try {
      vi.stubEnv('POPOST_MEDIA_MAX_TOTAL_UPLOAD_BYTES','40');
      expect(encode).toThrow(/总量/);
      vi.stubEnv('POPOST_MEDIA_MAX_TOTAL_UPLOAD_BYTES','500');
      vi.stubEnv('POPOST_MEDIA_MAX_UPLOAD_BYTES','1');
      writeFileSync(video,'bb');
      expect(encode).toThrow(/单个/);
      vi.stubEnv('MAAS_VIDEO_REF_IMAGES_FIELD','custom');
      expect(encode).toThrow(/字段/);
    } finally { vi.unstubAllEnvs(); }
    const row = { model:'demo', seconds:15, resolution:'720P', aspect:'16:9' };
    for (const receipt of ['invalid','{"pending":true}','{"task":"legacy"}','{"quoted":true}']) {
      rememberEdit(cfg,receipt,row);
    }
    expect(editHistory(cfg)).toEqual([]);
    for (let i=0;i<2;i++) rememberEdit(cfg,'{"task":"private-job","quoted":true}',row);
    expect(editHistory(cfg)).toEqual([{ ...row, completedAt: expect.any(String) }]);
    expect(editHistory({...cfg,apiKey:'other'})).toEqual([]);
    expect(editHistory({...cfg,baseUrl:'https://other.invalid'})).toEqual([]);
    expect(readFileSync(img,'utf8')).toBe('a');
  } finally { rmSync(home,{recursive:true,force:true}); }
});
