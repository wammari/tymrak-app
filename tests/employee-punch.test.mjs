import './_test-environment.mjs';
import test from 'node:test';import assert from 'node:assert/strict';
import handler from '../api/employee-punch.js';
import {createPunchClient} from '../punch-client.js';
const user='11111111-1111-4111-8111-111111111111';
const original=global.fetch;
test.afterEach(()=>{global.fetch=original;});
function res(){return {setHeader(){},status(n){this.code=n;return this;},json(b){this.body=b;return this;}};}
function setup(){process.env.SUPABASE_URL='https://example.supabase.co';process.env.SUPABASE_SECRET_KEY='sb_secret_test';}
function req(body,method='POST'){return {method,headers:{authorization:'Bearer session'},body};}
const body=()=>({requestId:crypto.randomUUID(),punchType:'clock_in',expectedLastId:null,employeeId:'attacker',punchedAt:'2099-01-01'});
test('API trusts only verified Auth ID and strips employee and timestamp input',async()=>{
 setup();let calls=0;global.fetch=async(url,init)=>{
  if(calls++===0) return Response.json({id:user});
  assert.deepEqual(JSON.parse(init.body),{p_auth_user_id:user,p_punch_type:'clock_in',p_request_id:b.requestId,p_expected_last_id:null,p_location:null,p_context:{}});
  assert.equal(init.headers.Authorization,undefined);return Response.json({success:true});
 };const b=body(),r=res();await handler(req(b),r);assert.equal(r.code,200);
});
test('anonymous and malformed punches are rejected before network access',async()=>{
 setup();global.fetch=()=>{throw new Error('unexpected network')};
 const r=res();await handler({method:'POST',headers:{},body:body()},r);assert.equal(r.code,401);
 for(const b of [{...body(),requestId:'bad'},{...body(),expectedLastId:5},{...body(),punchType:'edit'}]) {
  const r=res();await handler(req(b),r);assert.equal(r.code,400);
 }
});
test('expired and malformed sessions never reach privileged RPC',async()=>{
 setup();for(const response of [new Response('',{status:401}),Response.json({id:'bad'})]) {
  let calls=0;global.fetch=async()=>{calls++;return response;};const r=res();await handler(req(body()),r);
  assert.equal(r.code,401);assert.equal(calls,1);
 }
});
test('API maps inactive employee, stale state, lock and outages safely',async()=>{
 setup();for(const [result,status,expected] of [[{error:'employee_unavailable'},200,403],[{error:'stale_state'},200,409],[{code:'P0001'},400,409],[{code:'XX000',message:'secret'},500,503]]) {
  let calls=0;global.fetch=async()=>calls++===0?Response.json({id:user}):Response.json(result,{status});
  const r=res();await handler(req(body()),r);assert.equal(r.code,expected);assert.doesNotMatch(JSON.stringify(r.body),/secret/);
 }
});
test('GET reads state through verified identity without accepting a body identity',async()=>{
 setup();let calls=0;global.fetch=async(url,init)=>{
  if(calls++===0)return Response.json({id:user});
  assert.deepEqual(JSON.parse(init.body),{p_auth_user_id:user});return Response.json({punches:[],lastPunch:null});
 };const r=res();await handler(req({employeeId:'attacker'},'GET'),r);assert.equal(r.code,200);
});
function storage(){const data=new Map();return {getItem:k=>data.get(k),setItem:(k,v)=>data.set(k,v),removeItem:k=>data.delete(k)};}
test('lost response and reload preserve original request until confirmed',async()=>{
 const local=storage(),requests=[];let attempts=0;
 const request=async(_,b)=>{requests.push({...b});if(attempts++===0)throw new Error('network');return {ok:true,status:200,body:{success:true}};};
 const options={request,storage:local,key:'employee',randomUUID:()=>crypto.randomUUID()};
 const a=createPunchClient(options);await assert.rejects(a.record('clock_in',null));
 const b=createPunchClient(options);assert.ok(b.pending);await b.record('clock_out','999');
 assert.deepEqual(requests[0],requests[1]);assert.equal(b.pending,null);assert.equal(local.getItem('employee'),undefined);
});
test('5xx preserves request, definitive stale-state rejection clears it',async()=>{
 let status=503;const c=createPunchClient({request:async()=>({ok:false,status,body:{error:'retry'}}),storage:storage(),key:'employee',randomUUID:()=>crypto.randomUUID()});
 await assert.rejects(c.record('clock_in',null));assert.ok(c.pending);
 status=409;await assert.rejects(c.record('clock_in',null));assert.equal(c.pending,null);
});

test('future punches are excluded from summary without hiding the transition guard',async()=>{
 setup();const future={id:'99',punch_type:'clock_out',punched_at:'2999-01-01T00:00:00Z'};
 const past={id:'98',punch_type:'clock_in',punched_at:'2020-01-01T00:00:00Z'};
 let calls=0;global.fetch=async()=>calls++===0?Response.json({id:user}):Response.json({punches:[past,future],lastPunch:future});
 const r=res();await handler(req({},'GET'),r);assert.equal(r.code,200);
 assert.deepEqual(r.body.punches,[past]);assert.deepEqual(r.body.lastPunch,future);
});
test('future punch rejection explains that a manager correction is needed',async()=>{
 setup();let calls=0;global.fetch=async()=>calls++===0?Response.json({id:user}):Response.json({error:'future_punch'});
 const r=res();await handler(req(body()),r);assert.equal(r.code,409);
 assert.match(r.body.error,/future-dated punch/);assert.match(r.body.error,/manager/);assert.doesNotMatch(r.body.error,/Refresh/);
});

test('unsupported methods fail closed before authentication or database calls',async()=>{
 setup();global.fetch=()=>{throw new Error('unexpected network')};
 for(const method of ['PUT','PATCH','DELETE']) {
  const headers={};const response={setHeader(k,v){headers[k]=v;},status(n){this.code=n;return this;},json(b){this.body=b;return this;}};
  await handler(req(body(),method),response);
  assert.equal(response.code,405);
  assert.equal(headers.Allow,'GET, POST');
  assert.equal(headers['Cache-Control'],'no-store');
 }
});

test('geofence failures are reported safely without claiming a completed punch',async()=>{
 setup();
 const cases=[
  ['location_required',/location access/i],
  ['invalid_location',/verify your location/i],
  ['stale_location',/too old/i],
  ['inaccurate_location',/accuracy is too low/i],
  ['outside_geofence',/outside your assigned workplace/i],
  ['workplace_unassigned',/no active workplace/i]
 ];
 for(const [code,message] of cases){
  let calls=0;
  global.fetch=async()=>calls++===0?Response.json({id:user}):Response.json({error:code});
  const response=res();
  await handler(req(body()),response);
  assert.equal(calls,3,'sign-in, company access, punch');
  assert.equal(response.code,409);
  assert.equal(response.body.code,code);
  assert.match(response.body.error,message);
  assert.equal(response.body.success,undefined);
 }
});

test('the server adds connection details from Vercel, never from the request body',async()=>{
 setup();let sent;global.fetch=async(url,init)=>{if(!init?.body)return Response.json({id:user});sent=JSON.parse(init.body);return Response.json({success:true});};
 const b={...body(),context:{ip:'1.1.1.1'},location:{latitude:43.65,longitude:-79.38,accuracyMetres:10,capturedAt:Date.now(),touchPoints:0}};
 const r=res();await handler({method:'POST',body:b,headers:{authorization:'Bearer session','x-real-ip':'203.0.113.9','x-forwarded-for':'198.51.100.1, 10.0.0.1',
  'x-vercel-ip-latitude':'43.7','x-vercel-ip-longitude':'-79.4','x-vercel-ip-city':'Qu%C3%A9bec','user-agent':'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15'}},r);
 assert.equal(r.code,200);
 assert.deepEqual(sent.p_context,{ip:'203.0.113.9',networkLatitude:43.7,networkLongitude:-79.4,networkCity:'Québec',device:'computer_browser',userAgent:'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15'});
});
test('device kinds: app, phone, iPad and computer',async()=>{
 const {deviceKind}=await import('../api/_punch-context.js');
 assert.equal(deviceKind('Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148 TYMRAK-App'),'app');
 assert.equal(deviceKind('Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 Chrome/131 Mobile Safari/537.36'),'phone_browser');
 assert.equal(deviceKind('Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Safari/605.1.15',5),'phone_browser','iPad');
 assert.equal(deviceKind('Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36',0),'computer_browser');
 assert.equal(deviceKind(''),null);
});
test('outside the workplace connection gets a clear message',async()=>{
 setup();global.fetch=async(url,init)=>init?.body?Response.json({error:'outside_network'}):Response.json({id:user});
 const r=res();await handler(req({...body(),location:{latitude:1,longitude:1,accuracyMetres:5,capturedAt:1}}),r);
 assert.equal(r.code,409);assert.equal(r.body.code,'outside_network');assert.match(r.body.error,/Wi-Fi/);
});
