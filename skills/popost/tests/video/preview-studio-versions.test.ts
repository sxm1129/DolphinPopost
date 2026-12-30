import {describe,expect,it} from 'vitest';
import {createTestRuntime} from '../../src/testing/memory';
import {deleteVersion,readVersion,saveComment,saveVersion,studioMetadata} from '../../src/video/preview/studio-data';
import type {PreviewState} from '../../src/video/preview/protocol';

const state=(source:unknown)=>({source} as unknown as PreviewState);

const withSlowRead=(rt:ReturnType<typeof createTestRuntime>,targetSuffix:string)=>({
 ...rt,
 fs:{
  ...rt.fs,
  readText:async(p:string)=>{
   if(p.endsWith(targetSuffix))await new Promise(r=>setTimeout(r,5));
   return rt.fs.readText(p);
  },
 },
});

describe('Studio versions',()=>{
 it('deletes one saved version, its entry and its snapshot, and keeps the others',async()=>{
  const rt=createTestRuntime({files:{'/work/P/video.json':'{}'}});
  const first=await saveVersion(rt,'/work/P',{title:'one'},'First');
  const second=await saveVersion(rt,'/work/P',{title:'two'},'Second');
  await deleteVersion(rt,'/work/P',first.id);
  expect((await studioMetadata(rt,'/work/P',state({}))).versions.map(v=>v.id)).toEqual([second.id]);
  expect(await rt.fs.stat('/work/P/.studio/versions/'+first.id+'.json')).toBeNull();
  expect(await readVersion(rt,'/work/P',second.id)).toEqual({title:'two'});
 });
 it('refuses a version that is not in the list, and an id that is not one',async()=>{
  const rt=createTestRuntime({files:{'/work/P/video.json':'{}'}});
  const kept=await saveVersion(rt,'/work/P',{title:'one'},'First');
  await expect(deleteVersion(rt,'/work/P','missing-version-id')).rejects.toThrow('already deleted');
  await expect(deleteVersion(rt,'/work/P','../video')).rejects.toThrow('Invalid version ID');
  expect((await studioMetadata(rt,'/work/P',state({}))).versions.map(v=>v.id)).toEqual([kept.id]);
 });
 it('serializes concurrent version writes so no entries or snapshots are lost',async()=>{
  const base=createTestRuntime({files:{'/work/P/video.json':'{}'}});
  const rt=withSlowRead(base,'versions.json');
  const saved=await Promise.all(Array.from({length:8},(_,i)=>saveVersion(rt,'/work/P',{index:i},'V'+i)));
  const meta=await studioMetadata(base,'/work/P',state({}));
  expect(meta.versions.map(v=>v.id).sort()).toEqual(saved.map(v=>v.id).sort());
  for(const v of saved)expect(await readVersion(base,'/work/P',v.id)).toEqual({index:Number(v.name.slice(1))});
 });
 it('serializes concurrent comment writes and resolves without lost updates',async()=>{
  const base=createTestRuntime({files:{'/work/P/video.json':'{}'}});
  const rt=withSlowRead(base,'comments.json');
  await saveComment(rt,'/work/P',{frame:0,text:'seed'},100);
  const seed=(await studioMetadata(base,'/work/P',state({}))).comments[0]!;
  await Promise.all([
   ...Array.from({length:6},(_,i)=>saveComment(rt,'/work/P',{frame:i+1,text:'c'+i},100)),
   saveComment(rt,'/work/P',{id:seed.id,resolved:true},100),
  ]);
  const comments=(await studioMetadata(base,'/work/P',state({}))).comments;
  expect(comments).toHaveLength(7);
  expect(comments.find(c=>c.id===seed.id)?.resolved).toBe(true);
  expect(comments.filter(c=>c.id!==seed.id).map(c=>c.text).sort()).toEqual(['c0','c1','c2','c3','c4','c5']);
 });
 it('cleans up temp files on rename error and does not poison the write queue',async()=>{
  const base=createTestRuntime({files:{'/work/P/video.json':'{}'}});
  let failOnce=true;
  const flaky={
   ...base,
   fs:{
    ...base.fs,
    rename:async(from:string,to:string)=>{
     if(failOnce&&to.endsWith('/versions.json')){failOnce=false;throw new Error('simulated rename failure');}
     return base.fs.rename(from,to);
    },
   },
  };
  await expect(saveVersion(flaky,'/work/P',{title:'fail'},'Fail')).rejects.toThrow('simulated rename failure');
  expect((await base.fs.readdir('/work/P/.studio')).filter(n=>n.endsWith('.tmp'))).toEqual([]);
  await expect(deleteVersion(flaky,'/work/P','missing-version-id')).rejects.toThrow('already deleted');
  const ok=await saveVersion(flaky,'/work/P',{title:'ok'},'Ok');
  expect((await studioMetadata(base,'/work/P',state({}))).versions.map(v=>v.id)).toEqual([ok.id]);
  expect((await base.fs.readdir('/work/P/.studio')).filter(n=>n.endsWith('.tmp'))).toEqual([]);
 });
});
