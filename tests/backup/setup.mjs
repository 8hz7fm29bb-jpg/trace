import { PGlite } from '@electric-sql/pglite'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
export const root = fileURLToPath(new URL('../../', import.meta.url))
export const pg = new PGlite()
export const ids = Array.from(
  { length: 12 },
  (_, i) => '00000000-0000-4000-8000-' + String(i + 1).padStart(12, '0'),
)
export const paths = ['doc.jpg', 'label.jpg', 'extra.jpg', 'outside.jpg']
export const bytes = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAAoACgDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDiqKKK+aPjwooooAKKKKACiiigAooooAKKKKACiiigAooooAKKKKAP/9k=',
  'base64',
)
const [a, b, c, j, p1, p2, p3] = ids
await pg.exec(`
create role service_role; create role anon; create role authenticated;
create schema storage;create schema trace_private;
create function trace_private.is_active_account() returns boolean language sql as 'select true';
create table storage.objects(id uuid default gen_random_uuid(),name text,bucket_id text,version text default gen_random_uuid()::text,metadata jsonb);
create table trace_arrivals(id uuid primary key,delivery_date date,created_at timestamptz default now(),supplier text,internal_lot text,photo_path text,conforme boolean default true);
create table trace_arrival_photos(id uuid primary key,arrival_id uuid,photo_path text,photo_type text,created_at timestamptz default now());
create table trace_productions(id uuid primary key,name text,production_lot text,production_date date,expiry_date date,conservation text,created_at timestamptz default now());
create table trace_production_arrivals(production_id uuid,arrival_id uuid);
create table trace_accounts(id uuid default gen_random_uuid(),auth_user_id uuid,username text,role text,active boolean);
insert into trace_accounts(auth_user_id,username,role,active) values('${ids[10]}','TEST','ADMIN',true);
insert into trace_arrivals(id,delivery_date,supplier,internal_lot,photo_path) values
('${a}','2026-10-01','Fornitore A','ARR-01','doc.jpg'),('${b}','2026-10-31','Fornitore B','ARR-02','extra.jpg'),('${c}','2026-09-30','Esterno','PRE','outside.jpg');
insert into trace_arrival_photos(id,arrival_id,photo_path,photo_type) values('${p1}','${a}','doc.jpg','delivery'),('${p2}','${a}','label.jpg','product_label');
insert into trace_productions values('${j}','Test forno','PROD-TEST','2026-11-02','2026-11-09','FRIGO',now());
insert into trace_production_arrivals values('${j}','${a}'),('${j}','${c}');
`)
for (const p of paths)
  await pg.query("insert into storage.objects(name,bucket_id,metadata) values($1,'trace-arrivals',$2)", [
    p,
    JSON.stringify({ size: bytes.length }),
  ])
await pg.exec(fs.readFileSync(root + '/supabase/migrations/202611280001_trace_backup.sql', 'utf8'))
