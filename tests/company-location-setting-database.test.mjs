import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {PGlite} from '@electric-sql/pglite';

// Loads every migration in order (as production has them), then checks the per-company
// "Require workplace location to clock in" setting on the real punch path.
const org='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', emp='11111111-1111-4111-8111-111111111111', user='33333333-3333-4333-8333-333333333333';
let db;
test.before(async()=>{
 db=new PGlite();
 await db.exec(`create role anon;create role authenticated;create role service_role bypassrls;
 create schema auth;create table auth.users(id uuid primary key,email text,email_confirmed_at timestamptz,confirmed_at timestamptz,last_sign_in_at timestamptz);
 create function auth.uid() returns uuid language sql stable as $$select nullif(current_setting('request.jwt.claim.sub',true),'')::uuid$$;
 grant usage on schema auth to authenticated;grant execute on function auth.uid() to authenticated;
 create table employees(id uuid primary key,auth_user_id uuid,is_active boolean,invitation_status text,activated_at timestamptz,province text,email text,first_name text,last_name text);
 create table punches(id bigserial primary key,employee_id uuid references employees(id),punch_type text,punched_at timestamptz,source text);
 alter table employees enable row level security;alter table punches enable row level security;
 create policy "Employees can view own profile" on employees for select using(true);
 create policy "Employees can view own punches" on punches for select using(true);
 create policy "Employees can create own punches" on punches for insert with check(true);`);
 for(const name of fs.readdirSync(new URL('../supabase/migrations/',import.meta.url)).filter(n=>n>='202610010001').sort()){
  if(name==='202611100002_separate_le_delice_company.sql')continue; // one-time data move for a real company
  await db.exec(fs.readFileSync(new URL('../supabase/migrations/'+name,import.meta.url),'utf8'));
 }
 await db.exec(`insert into auth.users(id) values('${user}');
 insert into organizations(id,name) values('${org}','Demo Co');
 insert into employees(id,auth_user_id,is_active,invitation_status,province,organization_id,email) values('${emp}','${user}',true,'Account Activated','ON','${org}','demo@example.com');`);
});
test.after(async()=>db.close());
test.beforeEach(async()=>db.exec('begin'));
test.afterEach(async()=>db.exec('rollback'));
async function punch(type,location=null,last=null){
 return (await db.query('select record_geofenced_punch($1::uuid,$2::text,$3::uuid,$4::text,$5::jsonb,$6::uuid) result',[user,type,type?crypto.randomUUID():null,last,location,emp])).rows[0].result;
}

test('companies require a workplace location by default',async()=>{
 assert.equal((await db.query(`select require_workplace_location r from organizations where id=$1`,[org])).rows[0].r,true);
 assert.equal((await punch(null)).locationRequired,true);
 assert.equal((await punch('clock_in')).error,'location_required');
 assert.equal((await punch('clock_in',{latitude:43.65,longitude:-79.38,accuracyMetres:10,capturedAt:Date.now()})).error,'workplace_unassigned');
 assert.equal((await db.query('select count(*)::int n from punches')).rows[0].n,0);
});

test('with the setting off, employees clock in and out with no location and no workplace',async()=>{
 await db.query(`update organizations set require_workplace_location=false where id=$1`,[org]);
 assert.equal((await punch(null)).locationRequired,false);
 const a=await punch('clock_in');assert.equal(a.success,true,JSON.stringify(a));
 const b=await punch('clock_out',null,a.punch.id);assert.equal(b.success,true,JSON.stringify(b));
 assert.equal((await db.query('select count(*)::int n from punches')).rows[0].n,2);
 assert.equal((await db.query('select count(*)::int n from punch_location_verifications')).rows[0].n,0,'no location is stored');
 assert.equal((await punch('clock_in',null,null)).error,'stale_state','the usual state checks still apply');
});

test('the punch function stays service-only',async()=>{
 for(const role of ['anon','authenticated']){
  await db.exec('savepoint s');await db.exec(`set role ${role}`);
  try{await assert.rejects(punch(null),/permission denied/);}finally{await db.exec('rollback to s');await db.exec('reset role');}
 }
});
