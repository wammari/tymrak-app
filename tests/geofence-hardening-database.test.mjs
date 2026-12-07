import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {PGlite} from '@electric-sql/pglite';

// Every migration in order, then the hardened location check: connection evidence, flags for
// the manager, and the optional workplace internet rule.
const org='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', emp='11111111-1111-4111-8111-111111111111', user='33333333-3333-4333-8333-333333333333';
const admin='44444444-4444-4444-8444-444444444444', shop='55555555-5555-4555-8555-555555555555';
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
 insert into employees(id,auth_user_id,is_active,invitation_status,province,organization_id,email) values('${emp}','${user}',true,'Account Activated','ON','${org}','demo@example.com');
 insert into auth.users(id) values('${admin}');
 insert into user_roles(auth_user_id,role,organization_id) values('${admin}','admin','${org}');
 insert into workplaces(id,organization_id,name,latitude,longitude,radius_metres,is_active) values('${shop}','${org}','Main St',43.65,-79.38,100,true);
 insert into employee_workplaces(employee_id,workplace_id,organization_id) values('${emp}','${shop}','${org}');`);
});
test.after(async()=>db.close());
test.beforeEach(async()=>db.exec('begin'));
test.afterEach(async()=>db.exec('rollback'));
const here=(dLat=0,dLon=0,acc=10)=>({latitude:43.65+dLat,longitude:-79.38+dLon,accuracyMetres:acc,capturedAt:Date.now()});
const app={ip:'203.0.113.9',networkLatitude:43.7,networkLongitude:-79.4,networkCity:'Toronto',device:'app',userAgent:'TYMRAK app'};
async function last(){return (await db.query(`select punch_type from punches where employee_id=$1 order by id desc limit 1`,[emp])).rows[0]?.punch_type}
async function lastId(){return (await db.query(`select id::text from punches where employee_id=$1 order by id desc limit 1`,[emp])).rows[0]?.id??null}
async function punch(location,context,type){
 type ??= (await last())==='clock_in'?'clock_out':'clock_in';
 return (await db.query('select record_geofenced_punch($1::uuid,$2::text,$3::uuid,$4::text,$5::jsonb,$6::uuid,$7::jsonb) r',[user,type,crypto.randomUUID(),await lastId(),location,emp,context])).rows[0].r;
}
const evidence=async()=>(await db.query(`select v.*,host(client_ip) ip from punch_location_verifications v join punches p on p.id=v.punch_id order by p.id desc limit 1`)).rows[0];

test('a normal punch from the app is recorded with its connection details and no flags',async()=>{
 const r=await punch(here(),app);assert.equal(r.success,true,JSON.stringify(r));
 const v=await evidence();
 assert.equal(v.ip,'203.0.113.9');assert.equal(v.device_kind,'app');assert.equal(v.network_city,'Toronto');
 assert.ok(v.network_distance_km<10);assert.deepEqual(v.flags,[]);
});

test('punches still need to be inside the workplace, with or without connection details',async()=>{
 assert.equal((await punch(here(0.01),app)).error,'outside_geofence');
 assert.equal((await punch(here(0.0001,0,95),app)).error,'outside_geofence','the accuracy circle must fit inside');
 assert.equal((await punch(here(),null)).success,true,'connection details are optional evidence');
 assert.equal((await db.query('select count(*)::int n from punches')).rows[0].n,1);
});

test('a computer browser on a far-away connection is recorded but flagged',async()=>{
 const r=await punch(here(),{...app,device:'computer_browser',networkLatitude:45.5,networkLongitude:-73.57,networkCity:'Montreal'});
 assert.equal(r.success,true);
 assert.deepEqual((await evidence()).flags,['computer_browser','network_far']);
});

test('identical coordinates and sub-metre accuracy are flagged',async()=>{
 const spot={latitude:43.6501234,longitude:-79.3801234,accuracyMetres:0,capturedAt:Date.now()};
 assert.equal((await punch(spot,app)).success,true);
 assert.deepEqual((await evidence()).flags,['unusual_accuracy']);
 assert.equal((await punch({...spot,accuracyMetres:5,capturedAt:Date.now()},app)).success,true);
 assert.deepEqual((await evidence()).flags,['repeated_coordinates']);
});

test('impossible travel between punches is flagged',async()=>{
 await db.query(`insert into workplaces(id,organization_id,name,latitude,longitude,radius_metres,is_active) values('66666666-6666-4666-8666-666666666666',$1,'Ottawa',45.42,-75.69,100,true)`,[org]);
 await db.query(`insert into employee_workplaces(employee_id,workplace_id,organization_id) values($1,'66666666-6666-4666-8666-666666666666',$2)`,[emp,org]);
 assert.equal((await punch(here(),app)).success,true);
 const r=await punch({latitude:45.42,longitude:-75.69,accuracyMetres:10,capturedAt:Date.now()},{...app,networkLatitude:45.42,networkLongitude:-75.69});
 assert.equal(r.success,true);
 assert.deepEqual((await evidence()).flags,['impossible_travel']);
});

test('with a workplace internet rule, punches must come from that connection',async()=>{
 await db.query(`update workplaces set allowed_networks='{203.0.113.0/24}' where id=$1`,[shop]);
 assert.equal((await punch(here(),{...app,ip:'198.51.100.5'})).error,'outside_network');
 assert.equal((await punch(here(),{...app,ip:''})).error,'outside_network','no address = not on the workplace connection');
 assert.equal((await punch(here(),null)).error,'outside_network');
 assert.equal((await punch(here(0.01),app)).error,'outside_geofence','location is still checked first');
 assert.equal((await punch(here(),app)).success,true);
});

test('managers save the internet rule; private and malformed addresses are refused',async()=>{
 const save=async extra=>(await db.query(`select manage_workplaces_for_company($1,$2,$3::jsonb) r`,[admin,org,{id:shop,name:'Main St',address:'',latitude:43.65,longitude:-79.38,radiusMetres:100,isActive:true,employeeIds:[emp],...extra}])).rows[0].r;
 const nets=async()=>(await db.query(`select allowed_networks::text[] n from workplaces where id=$1`,[shop])).rows[0].n;
 for(const bad of [['192.168.1.20'],['10.0.0.0/8'],['not an address'],['0.0.0.0/0'],'203.0.113.7',Array(11).fill('203.0.113.7')])
  assert.equal((await save({allowedNetworks:bad})).error,'invalid_network',JSON.stringify(bad));
 assert.ok((await save({allowedNetworks:['203.0.113.7/32','2001:db8:1234:5678::/64']})).workplaces);
 assert.deepEqual((await nets()).sort(),['2001:db8:1234:5678::/64','203.0.113.7/32']);
 await save({});assert.equal((await nets()).length,2,'left out = unchanged');
 await save({allowedNetworks:[]});assert.deepEqual(await nets(),[]);
});

test('the punch functions stay service-only',async()=>{
 for(const role of ['anon','authenticated'])for(const fn of ['public.record_geofenced_punch(uuid,text,uuid,text,jsonb,uuid,jsonb)','tymrak_private.record_geofenced_punch(uuid,text,uuid,text,jsonb,uuid,jsonb)'])
  assert.equal((await db.query(`select has_function_privilege($1,$2,'execute') ok`,[role,fn])).rows[0].ok,false,role+' '+fn);
});
