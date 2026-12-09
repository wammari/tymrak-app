import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {PGlite} from '@electric-sql/pglite';

// Every migration in order: companies that exist when billing arrives are complimentary,
// and billing data is service-only.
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
  if(name==='202611100002_separate_le_delice_company.sql')continue;
  if(name==='202612070002_company_billing.sql')await db.exec(`insert into organizations(id,name) values('${org}','Demo Co')`); // one-time data move for a real company
  await db.exec(fs.readFileSync(new URL('../supabase/migrations/'+name,import.meta.url),'utf8'));
 }
 await db.exec(`insert into auth.users(id) values('${user}');
  insert into employees(id,auth_user_id,is_active,invitation_status,province,organization_id,email) values('${emp}','${user}',true,'Account Activated','ON','${org}','demo@example.com');`);
});
test.after(async()=>db.close());

test('companies that already existed are complimentary; new ones start with no billing row (trial)',async()=>{
 assert.equal((await db.query(`select status from company_billing where organization_id=$1`,[org])).rows[0].status,'complimentary');
 await db.query(`insert into organizations(id,name) values('bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb','New Co')`);
 assert.equal((await db.query(`select count(*)::int n from company_billing where organization_id='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'`)).rows[0].n,0);
 await assert.rejects(db.query(`update company_billing set status='free' where organization_id=$1`,[org]),/check/);
});
test('billing tables are service-only',async()=>{
 for(const role of ['anon','authenticated'])for(const table of ['company_billing','stripe_events'])for(const p of ['select','insert','update','delete'])
  assert.equal((await db.query(`select has_table_privilege($1,$2,$3) ok`,[role,'public.'+table,p])).rows[0].ok,false,`${role} ${p} ${table}`);
});

test('the server can read and write billing; it never deletes',async()=>{
 for(const [table,privs] of [['company_billing',['select','insert','update']],['stripe_events',['select','insert']]])
  for(const p of privs) assert.equal((await db.query(`select has_table_privilege('service_role',$1,$2) ok`,['public.'+table,p])).rows[0].ok,true,`service_role ${p} ${table}`);
});
