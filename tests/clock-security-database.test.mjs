import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {PGlite} from '@electric-sql/pglite';

// Loads every migration in order, then checks clock photos and approved phones on the real punch path.
const org='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', emp='11111111-1111-4111-8111-111111111111', user='33333333-3333-4333-8333-333333333333',
 emp2='22222222-2222-4222-8222-222222222222', user2='44444444-4444-4444-8444-444444444444', admin='55555555-5555-4555-8555-555555555555', org2='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const A='a'.repeat(64),B='b'.repeat(64);
let db;
test.before(async()=>{
 db=new PGlite();
 await db.exec(`create role anon;create role authenticated;create role service_role bypassrls;
 create schema auth;create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,confirmed_at timestamptz,last_sign_in_at timestamptz);
 create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
 grant usage on schema auth to authenticated;grant execute on function auth.uid() to authenticated;
 create table employees(id uuid primary key,auth_user_id uuid,is_active boolean,invitation_status text,activated_at timestamptz,province text,email text,first_name text,last_name text);
 create table punches(id bigserial primary key,employee_id uuid references employees(id),punch_type text,punched_at timestamptz,source text,location_name text);
 alter table employees enable row level security;alter table punches enable row level security;
 create policy "Employees can view own profile" on employees for select using(true);
 create policy "Employees can view own punches" on punches for select using(true);
 create policy "Employees can create own punches" on punches for insert with check(true);`);
 for(const name of fs.readdirSync(new URL('../supabase/migrations/',import.meta.url)).filter(n=>n>='202610010001').sort()){
  if(name==='202611100002_separate_le_delice_company.sql')continue; // one-time data move for a real company
  await db.exec(fs.readFileSync(new URL('../supabase/migrations/'+name,import.meta.url),'utf8'));
 }
 await db.exec(`insert into auth.users(id) values('${user}'),('${user2}'),('${admin}');
 insert into organizations(id,name,require_workplace_location) values('${org}','Demo Co',false),('${org2}','Other Co',false);
 insert into employees(id,auth_user_id,is_active,invitation_status,province,organization_id,email) values('${emp}','${user}',true,'Account Activated','ON','${org}','demo@example.com'),('${emp2}','${user2}',true,'Account Activated','ON','${org}','two@example.com');
 insert into user_roles(auth_user_id,role,organization_id) values('${admin}','admin','${org}');`);
});
test.after(async()=>db.close());
test.beforeEach(async()=>db.exec('begin'));
test.afterEach(async()=>db.exec('rollback'));

const one=async(sql,args=[])=>(await db.query(sql,args)).rows[0];
const settings=(photo,phone,who=admin,company=org)=>one('select set_clock_security($1,$2,$3,$4) r',[who,company,photo,phone]).then(x=>x.r);
async function punch(type,{as=user,employee=emp,device=A,last=null,request=crypto.randomUUID(),photo=false,label='iPhone'}={}){
 return (await one('select record_geofenced_punch($1::uuid,$2::text,$3::uuid,$4::text,null,$5::uuid,$6::jsonb) r',[as,type,type?request:null,last,employee,{...(device?{deviceHash:device,deviceLabel:label}:{}),...(photo?{photoUploaded:true}:{})}])).r;
}
const reserve=(request,type='clock_in',as=user)=>one('select reserve_punch_photo($1,$2,$3) r',[as,request,type]).then(x=>x.r);
const agree=(yes=true,as=user)=>one('select set_photo_agreement($1,$2,$3) r',[as,yes,'v1']).then(x=>x.r);
const manage=(action,employee=emp,who=admin,company=org)=>one('select manage_clock_security($1,$2,$3,$4) r',[who,company,employee,action]).then(x=>x.r);
const count=async()=>(await one('select count(*)::int n from punches')).n;

test('both settings are off by default and change nothing',async()=>{
 const state=await punch(null);assert.equal(state.photoRequired,false);assert.equal(state.phoneStatus,'not_required');
 assert.equal((await punch('clock_in',{device:null})).success,true);
 assert.deepEqual(await reserve(crypto.randomUUID()),{skip:true},'no photo is kept when photos are off');
 assert.equal((await one('select count(*)::int n from employee_clock_security')).n,0);
});
test('photos: agreement first, then a saved photo is needed to clock in and out, never for breaks',async()=>{
 await settings(true,false);
 assert.equal((await punch('clock_in')).error,'photo_agreement_required');
 assert.equal((await agree()).success,true);
 assert.equal((await punch('clock_in')).error,'photo_required');
 assert.equal((await punch('clock_in',{photo:true})).error,'photo_required','the server flag alone is not enough');
 const request=crypto.randomUUID();
 assert.deepEqual(await reserve(request),{path:`${org}/${emp}/${request}.jpg`});
 const a=await punch('clock_in',{request,photo:true});assert.equal(a.success,true,JSON.stringify(a));
 assert.equal(String((await one('select punch_id from punch_photos where request_id=$1',[request])).punch_id),a.punch.id);
 assert.deepEqual(await reserve(request),{skip:true},'a recorded punch\'s photo can never be replaced');
 assert.equal((await punch('clock_in',{request,photo:false})).punch.id,a.punch.id,'a retry returns the original answer');
 const b=await punch('break_start',{last:a.punch.id});assert.equal(b.success,true);
 assert.equal((await punch('clock_out',{last:b.punch.id})).error,'photo_required');
 assert.equal(await count(),2);
});
test("one employee can't use another's reserved photo",async()=>{
 await settings(true,false);await agree();await agree(true,user2);
 const request=crypto.randomUUID();await reserve(request);
 assert.equal((await reserve(request,'clock_in',user2)).error,'request_conflict');
 assert.equal((await punch('clock_in',{as:user2,employee:emp2,request,photo:true})).error,'photo_required');
});
test('exempt employees clock without a photo; withdrawing agreement stops photos',async()=>{
 await settings(true,false);await agree();await agree(false);
 assert.equal((await punch('clock_in')).error,'photo_agreement_required');
 assert.equal((await manage('exempt_photo')).success,true);
 assert.equal((await punch(null)).photoRequired,false);
 assert.deepEqual(await reserve(crypto.randomUUID()),{skip:true});
 assert.equal((await punch('clock_in')).success,true);
});
test('phones: the first is remembered, another is refused until a manager approves it',async()=>{
 await settings(false,true);
 assert.equal((await punch(null)).phoneStatus,'new');
 assert.equal((await punch('clock_in',{device:null})).error,'phone_unknown');
 const a=await punch('clock_in');assert.equal(a.success,true);
 assert.equal((await punch(null)).phoneStatus,'approved');assert.equal((await punch(null,{device:B})).phoneStatus,'needs_approval');
 assert.equal((await punch('clock_out',{device:B,last:a.punch.id,label:'Pixel 9'})).error,'phone_not_approved');
 assert.equal((await punch('break_start',{device:B,last:a.punch.id})).error,'phone_not_approved','breaks too');
 assert.equal((await punch(null,{device:B})).phoneStatus,'waiting');assert.equal(await count(),1);
 assert.equal((await manage('approve_phone')).success,true);
 assert.equal((await punch('clock_out',{device:B,last:a.punch.id})).success,true);
 assert.equal((await punch(null)).phoneStatus,'needs_approval','the old phone stops working');
 assert.equal((await manage('approve_phone')).error,'nothing_pending');
});
test("a coworker's phone needs approval even as someone's first phone",async()=>{
 await settings(false,true);assert.equal((await punch('clock_in')).success,true);
 assert.equal((await punch('clock_in',{as:user2,employee:emp2})).error,'phone_not_approved');
 assert.equal((await manage('approve_phone',emp2)).success,true);
 assert.equal((await punch('clock_in',{as:user2,employee:emp2})).success,true,'a shared tablet works once approved');
});
test('a refused punch does not register the phone; declining and resetting work',async()=>{
 await settings(false,true);
 assert.equal((await punch('clock_out')).error,'invalid_transition');
 assert.equal((await punch(null)).phoneStatus,'new');
 await punch('clock_in');await punch('clock_out',{device:B});
 assert.equal((await manage('decline_phone')).success,true);assert.equal((await punch(null,{device:B})).phoneStatus,'needs_approval');
 await manage('reset_phone');assert.equal((await punch(null,{device:B})).phoneStatus,'new');
});
test('permissions: admins change settings, managers only their people and not themselves, companies stay apart',async()=>{
 assert.equal((await settings(true,true,user)).error,'admin_required');assert.equal((await settings(true,true,admin,org2)).error,'admin_required');
 assert.equal((await manage('reset_phone',emp,user)).error,'manager_required');
 assert.equal((await manage('reset_phone',emp,admin,org2)).error,'manager_required');
 await db.exec(`insert into user_roles(auth_user_id,role,organization_id) values('${user2}','manager','${org}');`);
 assert.equal((await manage('reset_phone',emp,user2)).error,'employee_not_found','not at their workplace');
 await db.exec(`insert into workplaces(id,organization_id,name,address,latitude,longitude,radius_metres,is_active) values('99999999-9999-4999-8999-999999999999','${org}','Shop','1 Main',43,-79,100,true);
  insert into manager_workplaces(manager_id,workplace_id,organization_id) values('${user2}','99999999-9999-4999-8999-999999999999','${org}');
  insert into employee_workplaces(employee_id,workplace_id,organization_id) values('${emp}','99999999-9999-4999-8999-999999999999','${org}'),('${emp2}','99999999-9999-4999-8999-999999999999','${org}');`);
 assert.equal((await manage('reset_phone',emp,user2)).success,true);
 assert.equal((await manage('exempt_photo',emp2,user2)).error,'own_account');
});
test('clean-up: old, refused and removed photos are due; current ones are kept',async()=>{
 await settings(true,false);await agree();
 const request=crypto.randomUUID();await reserve(request);const a=await punch('clock_in',{request,photo:true});
 const due=async()=>(await db.query('select * from punch_photos_due(500)')).rows.map(r=>r.storage_path);
 assert.deepEqual(await due(),[]);
 await db.exec(`update punch_photos set created_at=now()-interval '89 days'`);assert.deepEqual(await due(),[]);
 await db.exec(`update punch_photos set created_at=now()-interval '91 days'`);assert.equal((await due()).length,1);
 await db.exec(`update punch_photos set created_at=now()-interval '2 days'`);assert.deepEqual(await due(),[]);
 await db.query('update punch_photos set punch_id=null');assert.equal((await due()).length,1,'the punch was removed');
 const path=`reference/${org}/${emp}/x.jpg`;
 assert.equal((await one('select set_reference_photo($1,$2,$3,$4) r',[admin,org,emp,`reference/${org2}/${emp}/x.jpg`])).r.error,'invalid_request');
 assert.equal((await one('select set_reference_photo($1,$2,$3,$4) r',[admin,org,emp,path])).r.success,true);
 assert.ok(!(await due()).includes(path));await agree(false);assert.ok((await due()).includes(path),'withdrawn agreement');
 await db.query('select punch_photos_deleted($1)',[await due()]);assert.deepEqual(await due(),[]);assert.ok(a.success);
});
test('a manager can still remove a punch that has a photo',async()=>{
 await settings(true,false);await agree();const request=crypto.randomUUID();await reserve(request);const a=await punch('clock_in',{request,photo:true});
 const r=(await one('select correct_punch($1,$2,$3,$4,$5,null,null,$6) r',[admin,org,emp,'remove',a.punch.id,'Wrong person clocked'])).r;assert.equal(r.success,true,JSON.stringify(r));
 assert.equal((await one('select punch_id from punch_photos')).punch_id,null);
});
test('nothing is reachable from the browser',async()=>{
 for(const role of ['anon','authenticated'])for(const sql of ['select * from punch_photos','select * from employee_clock_security','select * from clock_security_events','select * from punch_photos_due(5)',
  `select set_clock_security('${admin}','${org}',false,false)`,`select set_photo_agreement('${user}',true,'x')`,`select reserve_punch_photo('${user}','${crypto.randomUUID()}','clock_in')`]){
  await db.exec('savepoint s');await db.exec(`set role ${role}`);
  try{await assert.rejects(db.query(sql),/permission denied/,sql);}finally{await db.exec('rollback to s');await db.exec('reset role');}
 }
});

test('photo review: the check is noted once, managers decide only for their people, companies stay apart',async()=>{
 await settings(true,false);await agree();const request=crypto.randomUUID();await reserve(request);
 await db.query("select note_photo_check($1,'not_seen')",[request]);await db.query("select note_photo_check($1,'many')",[request]);
 const a=await punch('clock_in',{request,photo:true});await db.query("select note_photo_check($1,'one')",[request]);
 assert.equal((await one('select face_check from punch_photos')).face_check,'not_seen','fixed once the punch is recorded');
 const review=(who,verdict,company=org)=>one('select review_punch_photo($1,$2,$3,$4) r',[who,company,a.punch.id,verdict]).then(x=>x.r);
 assert.equal((await review(admin,'maybe')).error,'invalid_request');assert.equal((await review(user,'ok')).error,'manager_required');assert.equal((await review(admin,'ok',org2)).error,'manager_required');
 await db.exec(`insert into user_roles(auth_user_id,role,organization_id) values('${user2}','manager','${org}');`);assert.equal((await review(user2,'ok')).error,'photo_not_found','not their employee');
 assert.equal((await review(admin,'ok')).success,true);assert.equal((await review(admin,'not_them')).success,true);
 const saved=await one('select review,reviewed_by from punch_photos');assert.equal(saved.review,'not_them');assert.equal(saved.reviewed_by,admin);
 for(const role of ['anon','authenticated']){await db.exec('savepoint s');await db.exec(`set role ${role}`);try{await assert.rejects(db.query(`select review_punch_photo('${admin}','${org}',1,'ok')`),/permission denied/);}finally{await db.exec('rollback to s');await db.exec('reset role');}}
});
