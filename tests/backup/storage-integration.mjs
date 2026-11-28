import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { createClient } from '@supabase/supabase-js'
import { writeZip, inspectZip } from '../../lib/backup.ts'

const {API_URL, DB_URL, SERVICE_ROLE_KEY, ANON_KEY}=process.env
for(const address of [API_URL,DB_URL]) assert.ok(['127.0.0.1','localhost'].includes(new URL(address).hostname))
const client=createClient(API_URL,SERVICE_ROLE_KEY,{auth:{persistSession:false}})
const admin=createClient(API_URL,ANON_KEY,{auth:{persistSession:false}})
function checked({data,error}){assert.ifError(error);return data}
const sql=source=>execFileSync('psql',[DB_URL,'-X','-v','ON_ERROR_STOP=1','-q'],{input:source,stdio:['pipe','inherit','inherit']})
const user=checked(await client.auth.admin.createUser({email:'test@example.com',password:'fixture-pass-123',email_confirm:true})).user
const receipt=randomUUID()
sql(`
create schema trace_private;
create function trace_private.is_active_account() returns boolean language sql as 'select true';
create table public.trace_accounts(auth_user_id uuid primary key,role text,active boolean);
create table public.trace_arrivals(id uuid primary key,delivery_date date,created_at timestamptz default now(),supplier text,internal_lot text,photo_path text);
create table public.trace_arrival_photos(id uuid primary key,arrival_id uuid,photo_path text,photo_type text);
create table public.trace_productions(id uuid primary key,production_date date);
create table public.trace_production_arrivals(arrival_id uuid,production_id uuid);
insert into public.trace_accounts values('${user.id}','ADMIN',true);
insert into public.trace_arrivals values('${receipt}','2026-10-01',now(),'Test','ARR-TEST','doc.png');
insert into public.trace_arrival_photos values(gen_random_uuid(),'${receipt}','label.png','product_label');
grant select on public.trace_accounts to service_role;`)
sql(readFileSync(new URL('../../supabase/migrations/202611280001_trace_backup.sql',import.meta.url),'utf8'))
sql("notify pgrst,'reload schema';")
const session=checked(await admin.auth.signInWithPassword({email:'test@example.com',password:'fixture-pass-123'})).session
const edge=async body=>{
 const res=await fetch(API_URL+'/functions/v1/trace-backup',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+session.access_token,apikey:ANON_KEY},body:JSON.stringify(body)})
 if(!res.ok)throw Error('trace-backup '+body.action+' '+res.status+' '+await res.text())
 return res
}
const api=async body=>(await edge(body)).json()
const bucket='trace-arrivals'
checked(await client.storage.createBucket(bucket,{public:false}))
const files=client.storage.from(bucket)
const bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jQ1sAAAAASUVORK5CYII=','base64')
for(const path of ['doc.png','label.png'])checked(await files.upload(path,bytes,{contentType:'image/png'}))
const dates={lo:'2026-10-01',hi:'2026-10-01'}
const bk=await api({action:'start',...dates})
const chunks=[]
await writeZip(bk,new WritableStream({write:chunk=>chunks.push(chunk)}),async p=>{
 const res=await edge({action:'photo',id:bk.id,source:p.source_id})
 return {blob:await res.blob(),hash:res.headers.get('X-Trace-SHA256')}
},()=>{})
await api({action:'finish',id:bk.id})
const {hashes}=await inspectZip(new File(chunks,'test.zip'),id=>api({action:'expected',id}),()=>{})
checked(await files.update('label.png',bytes,{contentType:'image/png'}))
const {ticket,states}=await api({action:'review',id:bk.id,hashes})
const doc=bk.snapshot.photos.find(p=>p.path==='doc.png')
assert.equal(states[doc.source_id],'ok')
assert.notEqual(states[bk.snapshot.photos.find(p=>p.path==='label.png').source_id],'ok')
const removal={action:'remove',id:bk.id,source:doc.source_id,ticket,confirmed:true}
assert.equal((await api(removal)).state,'rimossa')
assert.equal((await api(removal)).state,'archiviata')
assert.ok((await files.download('doc.png')).error)
assert.equal(checked(await files.download('label.png')).size,bytes.length)
const snapshot=await api({action:'preview',...dates})
assert.ok(snapshot.photos.find(p=>p.path==='doc.png').archived_at)
assert.equal(snapshot.arrivals[0].internal_lot,'ARR-TEST')
console.log('Collaudo superato su Auth, PostgREST, Edge Runtime e Supabase Storage locali.')
