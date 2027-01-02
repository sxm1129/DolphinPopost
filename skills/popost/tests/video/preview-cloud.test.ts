import {describe,expect,it} from 'vitest';
import {createTestRuntime} from '../../src/testing/memory';
import {resolve} from '../../src/video/timeline/resolve';
import {namedFiles} from '../../src/video/project/check';
import {parseProject} from '../../src/video/project/schema';
import type {PreviewState} from '../../src/video/preview/protocol';
import type {Project} from '../../src/video/types';
import {createVideoCloud,projectFiles} from '../../src/video/preview/cloud';
import {CloudService,type CloudProjectAdapter} from '../../src/cloud/service';
import type {CloudRecord} from '../../src/cloud/state';
import {settled} from '../cloud-helpers';

describe('video cloud serialization',()=>{
 it('collects only referenced media and recursive scene dependencies',async()=>{
  const rt=createTestRuntime({files:{'/work/P/assets/actor.mp4':'video','/work/P/scenes/a.html':'<link href="look.css"><img src="../assets/card.png"><script src="clock.js"></script>','/work/P/scenes/look.css':'body{background:url(../assets/bg.png)}','/work/P/scenes/clock.js':'/* scene */','/work/P/assets/card.png':'picture','/work/P/assets/bg.png':'background','/work/P/credentials.json':'private','/work/P/.studio/notes.json':'private'}});
  const files=await projectFiles(rt,'/work/P',{materials:[{file:'assets/actor.mp4'}],segments:[{base:{scene:'scenes/a.html'}}]});
  expect(files.map(f=>f.path)).toEqual(['assets/actor.mp4','assets/bg.png','assets/card.png','scenes/a.html','scenes/clock.js','scenes/look.css']);
 });
 it('collects overlay scenes and the speech receipts of clips, which the check and the page read',async()=>{
  const rt=createTestRuntime({files:{'/work/P/assets/host.mp4':'video','/work/P/assets/host.mp4.speech.json':'{"text":"hi"}','/work/P/assets/broll.mp4':'video','/work/P/scenes/ov-01.html':'<link href="../css/look.css">','/work/P/css/look.css':'h1{}','/work/P/assets/host.mp4.generation.json':'local receipt'}});
  const source={materials:[{id:'host',kind:'video',file:'assets/host.mp4'},{id:'broll',kind:'video',file:'assets/broll.mp4'}],segments:[{base:{material:'host',overlay:{scene:'scenes/ov-01.html'}}},{base:{material:'broll'}}]};
  const files=await projectFiles(rt,'/work/P',source);
  expect(files.map(f=>f.path)).toEqual(['assets/broll.mp4','assets/host.mp4','assets/host.mp4.speech.json','css/look.css','scenes/ov-01.html']);
 });
 it('sends every file the engine check names for a project',async()=>{
  const source={version:1,canvas:{width:1080,height:1920,fps:30},materials:[{id:'host',kind:'video',file:'assets/host.mp4'},{id:'vo',kind:'audio',file:'assets/vo.mp3',words:'assets/vo.words.json'}],segments:[{id:'a',frames:30,base:{material:'host',overlay:{scene:'scenes/ov.html'}}},{id:'b',frames:30,base:{scene:'scenes/b.html'}}],tracks:[]};
  const parsed=parseProject(source).project!;
  const named=namedFiles(parsed);
  const rt=createTestRuntime({files:Object.fromEntries([...named.files,...named.scenes].map(f=>['/work/P/'+f,'x']))});
  const sent=new Set((await projectFiles(rt,'/work/P',source)).map(f=>f.path));
  expect([...named.files,...named.scenes].filter(f=>!sent.has(f))).toEqual([]);
 });
 it('refuses a scene dependency that escapes the project folder',async()=>{
  const rt=createTestRuntime({files:{'/work/P/a.html':'<img src="../private.png">','/work/private.png':'private'}});
  await expect(projectFiles(rt,'/work/P',{segments:[{base:{scene:'a.html'}}]})).rejects.toThrow('outside the project');
 });
 it('reuses the image editor authorization and keyed auto-save lifecycle with a video adapter',async()=>{
  const rt=createTestRuntime({env:{POPOST_API_KEY:'test-key'}});let revision='one',record:CloudRecord|null=null,pushes=0;
  const adapter:CloudProjectAdapter={info:async()=>({projectId:'project-video-01',title:'Video',pages:1}),record:async()=>record,revision:async()=>revision,push:async()=>{pushes++;record={projectId:'project-video-01',assets:{},deckId:'deck',webUrl:'https://popost.ai/zh/workspace/projects/deck',fingerprint:revision};}};
  const service=new CloudService(rt,()=>'/work/P',{project:adapter,debounceMs:1});service.autoStart();await settled(()=>pushes===1);expect((await service.status()).dirty).toBe(false);revision='two';service.scheduleAutoPush();await new Promise(r=>setTimeout(r,10));await settled(()=>pushes===2);expect((await service.status()).state).toBe('saved');service.dispose();
 });
 it('automatically syncs when a running editor observes a newly authorized device account',async()=>{
  const base=createTestRuntime();let connected=false,pushes=0,record:CloudRecord|null=null;
  const rt={...base,refreshAccount:()=>({env:base.env,deviceAccess:connected?async()=> 'pat_device_'+ 'a'.repeat(43):undefined})};
  const adapter:CloudProjectAdapter={info:async()=>({projectId:'project-video-01',title:'Video',pages:0}),record:async()=>record,revision:async()=>'one',push:async client=>{expect(client.hasKey()).toBe(true);pushes++;record={projectId:'project-video-01',assets:{},deckId:'deck',webUrl:'https://popost.ai/project',fingerprint:'one'};}};
  const cloud=new CloudService(rt,()=>'/work/P',{project:adapter});cloud.autoStart();expect((await cloud.status()).mode).toBe('anonymous');expect(pushes).toBe(0);connected=true;expect((await cloud.status()).mode).toBe('keyed');await settled(()=>pushes===1);expect((await cloud.status()).state).toBe('saved');cloud.dispose();
 });
 it('does not upload anonymous projects before authorization',async()=>{
  const rt=createTestRuntime();let pushes=0;const adapter:CloudProjectAdapter={info:async()=>({projectId:'project-video-01',title:'Video',pages:1}),record:async()=>null,revision:async()=>'one',push:async()=>{pushes++;}};
  const service=new CloudService(rt,()=>'/work/P',{project:adapter});service.autoStart();service.scheduleAutoPush();expect((await service.status()).mode).toBe('anonymous');await expect(service.start('zh')).rejects.toMatchObject({code:'CONNECT_UNAVAILABLE'});expect((await service.push({lang:'zh'})).error?.code).toBe('LOGIN_REQUIRED');expect(pushes).toBe(0);service.dispose();
 });
 it('syncs the real video adapter, preserves source and reuses media after a text edit without persisting credentials',async()=>{
  const syncs:Record<string,unknown>[]=[],uploads:Record<string,unknown>[]=[];let puts=0;
  const rt=createTestRuntime({env:{POPOST_API_KEY:'video-test-key'},files:{'/work/P/assets/card.png':'picture-bytes'},fetchHandler:async request=>{
   const url=new URL(request.url);
   if(url.hostname==='storage.test'){
    expect(request.method).toBe('PUT');expect(request.headers.get('authorization')).toBeNull();expect(await request.text()).toBe('picture-bytes');puts++;return new Response('',{status:200});
   }
   const body=await request.json() as Record<string,unknown>;
   if(url.pathname.endsWith('/uploads')){uploads.push(body);return Response.json({success:true,data:{uploadId:'file-upload',uploadUrl:'https://storage.test/upload',headers:{'content-type':'application/octet-stream'}}});}
   if(url.pathname.endsWith('/projects/sync')){syncs.push(body);return Response.json({success:true,data:{deckId:'saved-video',webUrl:'https://popost.ai/zh/workspace/projects/saved-video',assetsUrl:'https://popost.ai/zh/assets',version:syncs.length}});}
   throw Error('Unexpected request');
  }});
  const p:Project={version:1,canvas:{width:320,height:180,fps:30},materials:[{id:'card',kind:'image',file:'assets/card.png'}],segments:[{id:'a',frames:60,base:{color:'#111111'}}],tracks:[]};
  let state:PreviewState={generation:0,project:{dir:'/work/P',name:'Video'},source:p,resolved:resolve(p),problems:[],measure:null,referenceMeasure:null,score:null,notes:null,reference:null,messages:[]};
  const cloud=createVideoCloud(rt,'/work/P',async()=>state);
  expect((await cloud.push({lang:'zh'})).state).toBe('saved');
  const updated:Project={...p,tracks:[{id:'text',type:'text',text:'Edited caption',box:[0,0,1,.1],during:{segment:'a',from:0,to:60}}]};state={...state,source:updated,resolved:resolve(updated)};
  expect((await cloud.status()).dirty).toBe(true);expect((await cloud.push({lang:'zh'})).dirty).toBe(false);
  expect(uploads).toHaveLength(1);expect(puts).toBe(1);expect(syncs).toHaveLength(2);expect(syncs[1]?.projectId).toBe(syncs[0]?.projectId);
  expect(syncs[1]?.video).toMatchObject({source:updated,files:[{path:'assets/card.png',uploadId:'file-upload'}]});expect(syncs[1]?.html).toBeUndefined();
  expect(await rt.fs.readText('/work/P/.studio/cloud.json')).not.toContain('video-test-key');cloud.dispose();
 });

 it('uploads again the files the platform says it no longer holds, then syncs once more',async()=>{
  const syncs:Record<string,unknown>[]=[],uploads:Record<string,unknown>[]=[];let puts=0;
  const rt=createTestRuntime({env:{POPOST_API_KEY:'video-test-key'},files:{'/work/P/assets/card.png':'picture-bytes'},fetchHandler:async request=>{
   const url=new URL(request.url);
   if(url.hostname==='storage.test'){puts++;return new Response('',{status:200});}
   const body=await request.json() as Record<string,unknown>;
   if(url.pathname.endsWith('/uploads')){uploads.push(body);return Response.json({success:true,data:{uploadId:'upload-'+uploads.length,uploadUrl:'https://storage.test/upload',headers:{}}});}
   if(url.pathname.endsWith('/projects/sync')){
    syncs.push(body);
    // The second save meets a platform that has dropped the bytes of the first upload.
    if(syncs.length===2)return Response.json({success:false,error:{code:'INVALID_REQUEST',message:'A file of this project is no longer stored.',details:{issues:[{path:'video.files.0.uploadId',message:'stale'}]}}},{status:400});
    return Response.json({success:true,data:{deckId:'saved-video',webUrl:'https://popost.ai/zh/workspace/projects/saved-video',assetsUrl:'https://popost.ai/zh/assets',version:syncs.length}});
   }
   throw Error('Unexpected request');
  }});
  const p:Project={version:1,canvas:{width:320,height:180,fps:30},materials:[{id:'card',kind:'image',file:'assets/card.png'}],segments:[{id:'a',frames:60,base:{material:'card',fit:'cover'}}],tracks:[]};
  let state:PreviewState={generation:0,project:{dir:'/work/P',name:'Video'},source:p,resolved:resolve(p),problems:[],measure:null,referenceMeasure:null,score:null,notes:null,reference:null,messages:[]};
  const cloud=createVideoCloud(rt,'/work/P',async()=>state);
  expect((await cloud.push({lang:'zh'})).state).toBe('saved');
  const updated:Project={...p,tracks:[{id:'text',type:'text',text:'Edited caption',box:[0,0,1,.1],during:{segment:'a',from:0,to:60}}]};state={...state,source:updated,resolved:resolve(updated)};
  expect((await cloud.push({lang:'zh'})).state).toBe('saved');
  const sent=(i:number)=>((syncs[i]?.video as {files:{path:string;uploadId:string}[]}).files.find(f=>f.path==='assets/card.png'))?.uploadId;
  expect(syncs).toHaveLength(3);expect(sent(1)).toBe(sent(0));expect(sent(2)).not.toBe(sent(0));
  expect(uploads.filter(u=>u.fileName==='card.png')).toHaveLength(2);expect(puts).toBe(uploads.length);cloud.dispose();
 });

 it('[Batch 3 regression] drops previous account record when writing intermediate upload state for a different account',async()=>{
  const rt=createTestRuntime({env:{POPOST_API_KEY:'account-b-key'},files:{'/work/P/assets/card.png':'picture-bytes'}});
  await rt.fs.mkdir('/work/P/.studio');
  await rt.fs.writeFile('/work/P/.studio/cloud.json',JSON.stringify({
   projectId:'proj-shared',
   scope:'old-account-scope',
   uploads:{oldhash:'old-upload'},
   record:{assets:{oldhash:'old-upload'},projectId:'proj-shared',deckId:'old-deck',webUrl:'https://popost.ai/zh/workspace/projects/old-deck',assetsUrl:'https://popost.ai/zh/assets',version:3,fingerprint:'old-fp',syncedAt:'2026-01-01T00:00:00Z'},
  }));
  let sawSyncFail=false;
  const rtWithFetch={...rt,fetch:async(input:RequestInfo|URL,init?:RequestInit)=>{
   const url=new URL(typeof input==='string'?input:input instanceof URL?input.href:input.url);
   if(url.hostname==='storage.test')return new Response('',{status:200});
   if(url.pathname.endsWith('/uploads'))return Response.json({success:true,data:{uploadId:'new-upload',uploadUrl:'https://storage.test/new',headers:{}}});
   if(url.pathname.endsWith('/projects/sync')){sawSyncFail=true;return Response.json({success:false,error:{code:'SERVICE_UNAVAILABLE',message:'temporary'}},{status:503});}
   throw new Error(`Unexpected ${url.href} ${init?.method}`);
  }} as typeof rt;
  const p:Project={version:1,canvas:{width:320,height:180,fps:30},materials:[{id:'card',kind:'image',file:'assets/card.png'}],segments:[{id:'a',frames:60,base:{material:'card',fit:'cover'}}],tracks:[]};
  const state:PreviewState={generation:0,project:{dir:'/work/P',name:'Video'},source:p,resolved:resolve(p),problems:[],measure:null,referenceMeasure:null,score:null,notes:null,reference:null,messages:[]};
  const cloud=createVideoCloud(rtWithFetch,'/work/P',async()=>state);
  await cloud.push({lang:'zh'});
  expect(sawSyncFail).toBe(true);
  const persisted=JSON.parse(await rt.fs.readText('/work/P/.studio/cloud.json')) as {scope:string;uploads:Record<string,string>;record?:unknown};
  expect(persisted.scope).not.toBe('old-account-scope');
  expect(persisted.record).toBeUndefined();
  expect(Object.values(persisted.uploads)).not.toContain('old-upload');
  cloud.dispose();
 });

 it('[Batch 2 P2] handles literal percent signs in scene asset paths and cleans up UUID temp files on rename failure',async()=>{
  const rt=createTestRuntime({env:{POPOST_API_KEY:'video-test-key'},files:{'/work/P/assets/100%sale.png':'pct-bytes','/work/P/scenes/s.html':'<img src="../assets/100%sale.png">'}});
  const files=await projectFiles(rt,'/work/P',{segments:[{base:{scene:'scenes/s.html'}}]});
  expect(files.map(f=>f.path)).toEqual(['assets/100%sale.png','scenes/s.html']);

  const failRenameRt={...rt,fs:{...rt.fs,rename:async()=>{throw new Error('rename blocked');}}};
  const p:Project={version:1,canvas:{width:320,height:180,fps:30},materials:[],segments:[{id:'a',frames:30,base:{color:'#111111'}}],tracks:[]};
  const state:PreviewState={generation:0,project:{dir:'/work/P',name:'Video'},source:p,resolved:resolve(p),problems:[],measure:null,referenceMeasure:null,score:null,notes:null,reference:null,messages:[]};
  const cloud=createVideoCloud(failRenameRt,'/work/P',async()=>state);
  await expect(cloud.push({lang:'zh'})).resolves.toMatchObject({
   ok:true,
   mode:'keyed',
   state:'failed',
   dirty:true,
   error:{code:'Error',message:'rename blocked'},
  });
  const entries=await rt.fs.readdir('/work/P/.studio');
  expect(entries.filter(n=>n.endsWith('.tmp'))).toEqual([]);
  cloud.dispose();
 });

 it('[Batch 6a] rejects private/metadata/loopback uploadUrls for non-loopback baseUrl, passes redirect: error, cancels and refuses 307 without echoing location, handles BlockedFetchError, and permits loopback upload only for loopback baseUrl',async()=>{
  const p:Project={version:1,canvas:{width:320,height:180,fps:30},materials:[{id:'card',kind:'image',file:'assets/card.png'}],segments:[{id:'a',frames:30,base:{color:'#111111'}}],tracks:[]};
  const state:PreviewState={generation:0,project:{dir:'/work/P',name:'Video'},source:p,resolved:resolve(p),problems:[],measure:null,referenceMeasure:null,score:null,notes:null,reference:null,messages:[]};
  const badUrls=[
   'http://storage.test/upload',
   'https://169.254.169.254/latest/meta-data/',
   'https://10.0.0.1/upload',
   'https://172.16.0.1/upload',
   'https://192.168.1.1/upload',
   'https://[::ffff:a9fe:a9fe]/latest/meta-data/',
   'https://[::ffff:127.0.0.1]/upload',
   'https://metadata.google.internal/upload',
   'https://127.0.0.1:9000/upload',
   'http://127.0.0.1:9000/upload',
  ];
  for(const badUrl of badUrls){
   const puts:string[]=[];
   const rt=createTestRuntime({env:{POPOST_API_KEY:'video-test-key',POPOST_BASE_URL:'https://popost.ai/api/open/v1'},files:{'/work/P/assets/card.png':'picture-bytes'},fetchHandler:async request=>{
    const url=new URL(request.url);
    if(request.method==='PUT'){puts.push(request.url);return new Response('',{status:200});}
    if(url.pathname.endsWith('/uploads'))return Response.json({success:true,data:{uploadId:'up-bad',uploadUrl:badUrl,headers:{}}});
    throw new Error('Unexpected '+request.url);
   }});
   const cloud=createVideoCloud(rt,'/work/P',async()=>state);
   const status=await cloud.push({lang:'en'});
   expect(status.state,badUrl).toBe('failed');
   expect(status.error?.code,badUrl).toBe('BAD_URL');
   expect(puts,badUrl).toEqual([]);
   cloud.dispose();
  }

  const location='https://169.254.169.254/secret-hop';
  let bodyCanceled=false;
  const seen:Array<{url:string;method:string;redirect:RequestRedirect|undefined}>=[];
  const redirRt=createTestRuntime({env:{POPOST_API_KEY:'video-test-key',POPOST_BASE_URL:'https://popost.ai/api/open/v1'},files:{'/work/P/assets/card.png':'picture-bytes'},fetchHandler:async request=>{
   const url=new URL(request.url);
   if(url.hostname==='storage.test'){
    seen.push({url:request.url,method:request.method,redirect:request.redirect});
    return new Response(new ReadableStream({cancel:()=>{bodyCanceled=true;}}),{status:307,headers:{location}});
   }
   if(url.pathname.endsWith('/uploads'))return Response.json({success:true,data:{uploadId:'up-r',uploadUrl:'https://storage.test/r',headers:{}}});
   throw new Error('Unexpected '+request.url);
  }});
  const redirCloud=createVideoCloud(redirRt,'/work/P',async()=>state);
  const redirStatus=await redirCloud.push({lang:'en'});
  expect(redirStatus.state).toBe('failed');
  expect(redirStatus.error?.code).toBe('UPLOAD_FAILED');
  expect(redirStatus.error?.message).toContain('redirect refused, HTTP 307');
  expect(redirStatus.error?.message).not.toContain(location);
  expect(bodyCanceled).toBe(true);
  expect(seen).toEqual([{url:'https://storage.test/r',method:'PUT',redirect:'error'}]);
  redirCloud.dispose();

  const blockedRt=createTestRuntime({env:{POPOST_API_KEY:'video-test-key',POPOST_BASE_URL:'https://popost.ai/api/open/v1'},files:{'/work/P/assets/card.png':'picture-bytes'},fetchHandler:async request=>{
   const url=new URL(request.url);
   if(url.hostname==='storage.test')throw Object.assign(new Error('raw blocked text'),{name:'BlockedFetchError'});
   if(url.pathname.endsWith('/uploads'))return Response.json({success:true,data:{uploadId:'up-b',uploadUrl:'https://storage.test/b',headers:{}}});
   throw new Error('Unexpected '+request.url);
  }});
  const blockedCloud=createVideoCloud(blockedRt,'/work/P',async()=>state);
  const blockedStatus=await blockedCloud.push({lang:'en'});
  expect(blockedStatus.state).toBe('failed');
  expect(blockedStatus.error?.code).toBe('UPLOAD_FAILED');
  expect(blockedStatus.error?.message).toContain('this environment does not allow connections to storage.test');
  expect(blockedStatus.error?.message).not.toContain('raw blocked text');
  blockedCloud.dispose();

  const localSeen:Array<{url:string;redirect:RequestRedirect|undefined}>=[];
  const localRt=createTestRuntime({env:{POPOST_API_KEY:'video-test-key',POPOST_BASE_URL:'http://127.0.0.1:3000/api/open/v1'},files:{'/work/P/assets/card.png':'picture-bytes'},fetchHandler:async request=>{
   const url=new URL(request.url);
   if(url.pathname==='/storage/up-local'){localSeen.push({url:request.url,redirect:request.redirect});return new Response('',{status:200});}
   if(url.pathname.endsWith('/uploads'))return Response.json({success:true,data:{uploadId:'up-local',uploadUrl:'http://127.0.0.1:3000/storage/up-local',headers:{}}});
   if(url.pathname.endsWith('/projects/sync'))return Response.json({success:true,data:{deckId:'saved-local',webUrl:'http://127.0.0.1:3000/zh/workspace/projects/saved-local',assetsUrl:'http://127.0.0.1:3000/zh/assets',version:1}});
   throw new Error('Unexpected '+request.url);
  }});
  const localCloud=createVideoCloud(localRt,'/work/P',async()=>state);
  expect((await localCloud.push({lang:'en'})).state).toBe('saved');
  expect(localSeen).toEqual([{url:'http://127.0.0.1:3000/storage/up-local',redirect:'error'}]);
  localCloud.dispose();
 });

});
