import './_test-environment.mjs';
import test from 'node:test';import assert from 'node:assert/strict';import fs from 'node:fs';
import punchHandler from '../api/employee-punch.js';
import securityHandler from '../api/clock-security.js';
import photoHandler from '../api/punch-photo.js';
import agreementHandler from '../api/employee-photo-agreement.js';
import cleanupHandler,{runPhotoCleanup} from '../api/punch-photo-cleanup.js';
import {deviceDetails,photoBytes,MAX_PHOTO_BYTES} from '../api/_punch-photos.js';
import {createPunchClient} from '../punch-client.js';
import {cameraMessage,encodeFrame,tooDark,takePunchPhoto} from '../punch-camera.js';
import {checkFaces,countPeople} from '../face-counter.js';
import reviewHandler from '../api/photo-review.js';
import {phoneId} from '../phone-id.js';
const read=p=>fs.readFileSync(new URL('../'+p,import.meta.url),'utf8');
const user='11111111-1111-4111-8111-111111111111',org='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',emp='22222222-2222-4222-8222-222222222222',other='33333333-3333-4333-8333-333333333333';
const original=global.fetch;
test.beforeEach(()=>{process.env.SUPABASE_URL='https://example.supabase.co';process.env.SUPABASE_SECRET_KEY='sb_secret_test';});
test.afterEach(()=>{global.fetch=original;});
const res=()=>({headers:{},setHeader(k,v){this.headers[k]=v;},status(n){this.code=n;return this;},json(b){this.body=b;return this;}});
const jpeg=(size=2000)=>{const b=Buffer.alloc(size,7);b[0]=0xff;b[1]=0xd8;b[2]=0xff;b[size-2]=0xff;b[size-1]=0xd9;return b;};
const page=rows=>new Response(JSON.stringify(rows),{headers:{'content-range':`0-0/${rows.length}`,'content-type':'application/json'}});
const DEVICE='99999999-9999-4999-8999-999999999999';

function punchServer({punch={success:true},reserve={path:`${org}/${emp}/x.jpg`},upload=200,punchStatus=200}={}){
 const log=[];
 global.fetch=async(url,init={})=>{url=String(url);
  if(url.includes('/auth/v1/user'))return Response.json({id:user});
  if(url.includes('/rpc/reserve_punch_photo')){log.push(['reserve',JSON.parse(init.body)]);return Response.json(reserve);}
  if(url.includes('/storage/v1/')){log.push([init.method==='DELETE'?'delete':'upload',url,init]);return Response.json({},{status:init.method==='DELETE'?200:upload});}
  if(url.includes('/rpc/discard_punch_photo')){log.push(['discard']);return new Response(null,{status:204});}
  if(url.includes('/rpc/record_geofenced_punch')){log.push(['punch',JSON.parse(init.body)]);return Response.json(punch,{status:punchStatus});}
  return page([]);};
 return log;
}
const punchReq=(extra={},headers={})=>({method:'POST',headers:{authorization:'Bearer s',...headers},body:{requestId:crypto.randomUUID(),punchType:'clock_in',expectedLastId:null,...extra}});

test('photo is saved privately first, then claimed by the punch',async()=>{
 const log=punchServer(),r=res(),bytes=jpeg();
 await punchHandler(punchReq({photo:bytes.toString('base64'),context:{photoUploaded:true}},{'x-tymrak-device-id':DEVICE,'user-agent':'Mozilla/5.0 (Linux; Android 15; Pixel 9 Build/AP4A) Mobile TYMRAK-App'}),r);
 assert.equal(r.code,200);assert.deepEqual(log.map(x=>x[0]),['reserve','upload','punch']);
 assert.match(log[1][1],/\/storage\/v1\/object\/punch-photos\//);assert.equal(log[1][2].headers['Content-Type'],'image/jpeg');assert.deepEqual(Buffer.from(log[1][2].body),bytes);
 const c=log[2][1].p_context;assert.equal(c.photoUploaded,true);assert.match(c.deviceHash,/^[0-9a-f]{64}$/);assert.equal(c.deviceLabel,'Pixel 9 (TYMRAK app)');
 assert.doesNotMatch(JSON.stringify(log[2]),new RegExp(DEVICE),'the raw phone ID is never stored');
});
test("the phone can't claim a photo was saved",async()=>{const log=punchServer(),r=res();await punchHandler(punchReq({context:{photoUploaded:true},photoUploaded:true}),r);assert.equal(log[0][1].p_context.photoUploaded,undefined);});
test('refused punch: the photo is deleted and the reason is clear',async()=>{
 for(const [code,text] of [['phone_not_approved',/approved phone/],['photo_required',/photo is needed/],['outside_geofence',/outside/i],['stale_state',/./]]){
  const log=punchServer({punch:{error:code}}),r=res();await punchHandler(punchReq({photo:jpeg().toString('base64')}),r);
  assert.equal(r.code,409);assert.match(r.body.error,text);assert.deepEqual(log.map(x=>x[0]),['reserve','upload','punch','delete','discard']);}
});
test('uncertain failures keep the photo for the retry; a failed upload records nothing',async()=>{
 let log=punchServer({punch:{},punchStatus:500}),r=res();await punchHandler(punchReq({photo:jpeg().toString('base64')}),r);assert.equal(r.code,503);assert.ok(!log.some(x=>x[0]==='delete'));
 log=punchServer({upload:500});r=res();await punchHandler(punchReq({photo:jpeg().toString('base64')}),r);assert.equal(r.code,503);assert.ok(!log.some(x=>x[0]==='punch'));
});
test('a photo that is not needed is never uploaded',async()=>{const log=punchServer({reserve:{skip:true}}),r=res();await punchHandler(punchReq({photo:jpeg().toString('base64')}),r);assert.equal(r.code,200);assert.deepEqual(log.map(x=>x[0]),['reserve','punch']);});
test('only small JPEGs are accepted',async()=>{
 assert.ok(photoBytes(jpeg().toString('base64')));assert.equal(photoBytes(jpeg(MAX_PHOTO_BYTES+3).toString('base64')),null);
 for(const bad of ['',5,{},'<svg>'.repeat(90),Buffer.alloc(2000,1).toString('base64')])assert.equal(photoBytes(bad),null);
 global.fetch=()=>{throw new Error('no network')};const r=res();await punchHandler(punchReq({photo:'nope'}),r);assert.equal(r.code,400);assert.equal(r.body.code,'photo_invalid');
 assert.deepEqual(deviceDetails({headers:{'x-tymrak-device-id':'x'}}),{});
});

function managerServer({role='admin',scope=[emp],photos=[{request_id:'r',employee_id:emp,storage_path:`${org}/${emp}/r.jpg`}],rpc={success:true}}={}){
 const log=[];
 global.fetch=async(url,init={})=>{url=String(url);
  if(url.includes('/auth/v1/user'))return Response.json({id:user,email:'a@b.c'});
  if(url.includes('/user_roles?'))return Response.json([{role,organization_id:org,organization:{name:'Co',is_active:true}}]);
  if(url.includes('manager_employee_scope'))return Response.json({employeeIds:scope});
  if(url.includes('/storage/v1/')){log.push([init.method||'GET',url,init.body]);return init.method?Response.json({}):new Response(jpeg());}
  if(url.includes('/rpc/')){log.push(['rpc',url.split('/rpc/')[1],JSON.parse(init.body)]);return Response.json(rpc);}
  if(url.includes('/punch_photos?')){log.push(['photos',url]);return page(photos);}
  if(url.includes('/employee_clock_security?'))return page([{employee_id:emp,reference_path:null,pending_hash:'b'.repeat(64),pending_label:'Pixel',pending_at:'2026-12-21T00:00:00Z'},{employee_id:other,device_hash:'b'.repeat(64)}]);
  if(url.includes('/employees?'))return page([{id:emp,first_name:'Ana',last_name:'Li',auth_user_id:user}]);
  if(url.includes('/organizations?'))return page([{id:org,require_punch_photo:true,require_approved_phone:true}]);
  return page([]);};
 return log;
}
const manager=(method,extra)=>({method,headers:{authorization:'Bearer s'},...extra});
test('managers see photos only of people they manage, and only from their company',async()=>{
 let log=managerServer(),r=res();await photoHandler(manager('GET',{query:{punchId:'12'}}),r);assert.equal(r.code,200);assert.match(r.body.photo,/^data:image\/jpeg;base64,/);assert.equal(r.headers['Cache-Control'],'no-store');
 assert.ok(log[0][1].includes(`organization_id=eq.${org}`));
 log=managerServer({role:'manager',scope:[other]});r=res();await photoHandler(manager('GET',{query:{punchId:'12'}}),r);assert.equal(r.code,404);assert.ok(!log.some(x=>x[1].includes('/storage/')));
 for(const punchId of ['1 or 1','',undefined,'1,2']){r=res();await photoHandler(manager('GET',{query:{punchId}}),r);assert.equal(r.code,400);}
});
test('comparison photo: copied, saved, and the copy removed if saving fails',async()=>{
 let log=managerServer({rpc:{success:true,oldPath:'reference/old.jpg'}}),r=res();await photoHandler(manager('POST',{body:{punchId:'12'}}),r);assert.equal(r.code,200);
 assert.deepEqual(log.map(x=>x[0]),['photos','POST','rpc','DELETE']);assert.match(log[3][2],/old\.jpg/);
 log=managerServer({rpc:{error:'x'}});r=res();await photoHandler(manager('POST',{body:{punchId:'12'}}),r);assert.equal(r.code,409);assert.equal(log.at(-1)[0],'DELETE');
});
test('clock security: hashes stay on the server, unknown coworkers are not named, scope is checked',async()=>{
 managerServer();let r=res();await securityHandler(manager('GET'),r);assert.equal(r.code,200,JSON.stringify(r.body));assert.doesNotMatch(JSON.stringify(r.body),/bbbbbbbb/);
 assert.deepEqual(r.body.employees[0].request.usedBy,['another employee']);assert.equal(r.body.canChangeSettings,true);
 const log=managerServer({role:'manager',scope:[emp]});r=res();await securityHandler(manager('POST',{body:{action:'approve_phone',employeeId:other}}),r);assert.equal(r.code,404);assert.ok(!log.some(x=>x[0]==='rpc'));
 managerServer({rpc:{error:'admin_required'}});r=res();await securityHandler(manager('POST',{body:{action:'settings',requirePhoto:true,requirePhone:true}}),r);assert.equal(r.code,403);
 r=res();await securityHandler(manager('POST',{body:{action:'settings',requirePhoto:'yes',requirePhone:true}}),r);assert.equal(r.code,400);
});
test('agreement needs a sign-in and a clear yes or no',async()=>{
 let r=res();await agreementHandler({method:'POST',headers:{},body:{agree:true}},r);assert.equal(r.code,401);
 r=res();await agreementHandler({method:'POST',headers:{authorization:'Bearer s'},body:{}},r);assert.equal(r.code,400);
 managerServer();r=res();await agreementHandler({method:'POST',headers:{authorization:'Bearer s'},body:{agree:true}},r);assert.deepEqual(r.body,{agreed:true});
});
test('clean-up: only the scheduler, file before record, stops on failure',async()=>{
 process.env.CRON_SECRET='s'.repeat(20);let r=res();await cleanupHandler({method:'GET',headers:{}},r);assert.equal(r.code,401);
 const calls=[];let lists=[[{storage_path:'a'},{storage_path:'b'}],[]];
 global.fetch=async(url,init)=>{calls.push(String(url).split('/').at(-1));return String(url).endsWith('punch_photos_due')?Response.json(lists.shift()):Response.json({});};
 assert.deepEqual(await runPhotoCleanup({supabaseUrl:'https://x',secretKey:'sb_secret_x'}),{deleted:2});assert.deepEqual(calls,['punch_photos_due','punch-photos','punch_photos_deleted','punch_photos_due']);
 calls.length=0;lists=[[{storage_path:'a'}]];const ok=global.fetch;global.fetch=async(u,i)=>i.method==='DELETE'?new Response('',{status:500}):ok(u,i);
 await assert.rejects(runPhotoCleanup({supabaseUrl:'https://x',secretKey:'sb_secret_x'}));assert.ok(!calls.includes('punch_photos_deleted'));delete process.env.CRON_SECRET;
});
const store=()=>{const m=new Map();return{m,getItem:k=>m.get(k)??null,setItem:(k,v)=>m.set(k,v),removeItem:k=>m.delete(k)};};
test('clock screen: photo before location, never kept on the phone, cancelling records nothing',async()=>{
 const order=[],sent=[],s=store();
 const c=createPunchClient({request:async(_,b)=>{sent.push(b);return{ok:false,status:503,body:{}};},storage:s,key:'k',randomUUID:()=>crypto.randomUUID(),capturePhoto:async t=>{order.push('photo '+t);return{photo:'PHOTO',check:'one'};},captureLocation:async()=>{order.push('location');return{latitude:1};}});
 await assert.rejects(c.record('clock_in',null));assert.deepEqual(order,['photo clock_in','location']);assert.equal(sent[0].photo,'PHOTO');assert.equal(sent[0].photoCheck,'one');assert.doesNotMatch(s.getItem('k'),/PHOTO|latitude/);
 await assert.rejects(c.record('clock_out','5'));assert.equal(order[2],'photo clock_in','a retry is for the original punch');assert.equal(sent[1].requestId,sent[0].requestId);
 const d=createPunchClient({request:()=>{throw new Error('sent')},storage:store(),key:'k',randomUUID:()=>crypto.randomUUID(),capturePhoto:async()=>{throw new Error('cancelled');}});
 await assert.rejects(d.record('clock_in',null),/cancelled/);assert.equal(d.pending,null);
});
test('phone ID stays the same; camera problems are explained; photos shrink to fit',async()=>{
 const s=store();const id=phoneId(s,()=>crypto.randomUUID());assert.equal(phoneId(s),id);assert.equal(phoneId({getItem(){throw new Error();}}),null);
 assert.match(cameraMessage({name:'NotAllowedError'},true),/turn on Camera/);assert.match(cameraMessage({name:'NotFoundError'}),/No camera/);
 await assert.rejects(takePunchPhoto('clock_in',{devices:null,doc:{},prepare:async()=>{}}),/No camera/);
 assert.equal(encodeFrame({toDataURL:(_,q)=>'data:image/jpeg;base64,'+'x'.repeat(q>0.5?200000:900)}).length,900);assert.throws(()=>encodeFrame({toDataURL:()=>'data:,'+'x'.repeat(200000)}));
 assert.equal(tooDark(new Uint8ClampedArray(6400)),true);assert.equal(tooDark(new Uint8ClampedArray(6400).fill(120)),false);
});
test('app permissions, hosting rules and daily clean-up are set',()=>{
 assert.match(read('mobile/ios/App/App/Info.plist'),/NSCameraUsageDescription/);const m=read('mobile/android/app/src/main/AndroidManifest.xml');assert.match(m,/permission\.CAMERA/);assert.match(m,/hardware\.camera" android:required="false"/);assert.doesNotMatch(m,/RECORD_AUDIO/);
 assert.match(read('vercel.json'),/camera=\(self\)/);assert.match(read('vercel.json'),/punch-photo-cleanup/);assert.match(read('privacy.html'),/No face recognition is used/);
});
test('iPhone: camera reason, inline preview, never open in the background, test build uses the test site',()=>{
 const camera=read('punch-camera.js');assert.match(camera,/setAttribute\("playsinline"/);assert.match(camera,/visibilitychange/);assert.match(camera,/removeEventListener\("visibilitychange"/);assert.match(camera,/track\?\.muted/);
 assert.doesNotMatch(read('mobile/ios/App/App/Info.plist'),/NSMicrophoneUsageDescription|NSPhotoLibraryUsageDescription|NSFaceIDUsageDescription/);
 const scripts=JSON.parse(read('mobile/package.json')).scripts;assert.match(scripts['ios:test'],/tymrak-staging/);assert.doesNotMatch(scripts.ios,/staging/);
});

test('one-person check: counts people, ignores small background faces, and never blocks when it fails',async()=>{
 const f=(score,height)=>({score,height});
 assert.equal(countPeople([]),'none');assert.equal(countPeople([f(0.3,200)]),'none');assert.equal(countPeople([f(0.9,200)]),'one');
 assert.equal(countPeople([f(0.9,200),f(0.9,150)]),'many');assert.equal(countPeople([f(0.9,200),f(0.9,60)]),'one','someone far behind');
 assert.equal(await checkFaces({},{counter:async()=>async()=>'many'}),'many');
 assert.equal(await checkFaces({},{counter:async()=>{throw new Error('no graphics');}}),'unchecked');
 assert.equal(await checkFaces({},{counter:()=>new Promise(()=>{}),patience:5}),'unchecked');
});
test('no face-recognition model is shipped, and the counter loads from TYMRAK only',()=>{
 const files=fs.readdirSync(new URL('../',import.meta.url));assert.ok(files.includes('ssd_mobilenetv1_model.bin'));assert.ok(!files.some(f=>/recognition|age_gender|expression/.test(f)));
 const counter=read('face-counter.js');assert.match(counter,/loadFromUri\("\/"\)/);assert.doesNotMatch(counter,/https?:\/\/(?!github)|faceRecognition/i);
 assert.match(read('mobile/scripts/build-www.mjs'),/ssd_mobilenetv1_model\.bin/);
});
test('the check result is noted for the manager, odd values are ignored, and a failed note never stops the punch',async()=>{
 for(const [sent,noted] of [['one','one'],['not_seen','not_seen'],['unchecked',null],['many',null],[{},null],[undefined,null]]){
  punchServer();const base=global.fetch,notes=[];global.fetch=async(u,i)=>{if(String(u).includes('/rpc/note_photo_check')){notes.push(JSON.parse(i.body).p_check);return new Response('',{status:500});}return base(u,i);};
  const r=res();await punchHandler(punchReq({photo:jpeg().toString('base64'),photoCheck:sent}),r);assert.equal(r.code,200);assert.deepEqual(notes,noted?[noted]:[]);
 }
});
test('photo review: own people only, a day at a time, clear decisions',async()=>{
 const query={from:'2026-12-29T05:00:00Z',to:'2026-12-30T05:00:00Z'};
 const setup=options=>{const log=managerServer(options),base=global.fetch;global.fetch=async(u,i)=>{if(String(u).includes('/punches?'))return page([{id:12,punch_type:'clock_in',punched_at:'2026-12-29T13:00:00Z'}]);if(String(u).includes('/employees?'))return page([{id:emp,first_name:'Ana',last_name:'Li',auth_user_id:user}]);return base(u,i);};return log;};
 const photos=[{punch_id:12,employee_id:emp,face_check:'not_seen',review:null},{punch_id:13,employee_id:other,face_check:'one',review:null}];
 setup({photos});let r=res();await reviewHandler(manager('GET',{query}),r);assert.equal(r.code,200,JSON.stringify(r.body));
 assert.deepEqual(r.body.photos.map(p=>[p.punchId,p.name,p.check,p.canReview]),[['12','Ana Li','not_seen',true]]);
 setup({photos,role:'manager',scope:[emp]});r=res();await reviewHandler(manager('GET',{query}),r);assert.equal(r.body.photos[0].canReview,false,'not their own');
 for(const bad of [{},{from:'x',to:'y'},{from:query.to,to:query.from},{from:'2026-01-01T00:00:00Z',to:'2026-03-01T00:00:00Z'}]){r=res();await reviewHandler(manager('GET',{query:bad}),r);assert.equal(r.code,400);}
 const log=setup({});r=res();await reviewHandler(manager('POST',{body:{punchId:'12',verdict:'not_them'}}),r);assert.equal(r.code,200);assert.equal(log.at(-1)[2].p_organization_id,org);
 for(const body of [{punchId:'12',verdict:'maybe'},{punchId:'1 or 1',verdict:'ok'}]){r=res();await reviewHandler(manager('POST',{body}),r);assert.equal(r.code,400);}
});
