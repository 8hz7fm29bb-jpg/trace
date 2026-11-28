-- Only receipt photo references participate. Production labels have no Storage object here.
create table public.trace_backups (
  id uuid primary key default gen_random_uuid(), created_at timestamptz not null default now(),
  date_from date not null, date_to date not null, snapshot jsonb not null,
  complete boolean not null default false, check (date_from <= date_to)
);
create table public.trace_backup_hashes (
  backup_id uuid references public.trace_backups primary key, hashes jsonb not null default '{}'
);
create table public.trace_photo_archives (
  path text primary key, arrival_id uuid not null, backup_id uuid not null references public.trace_backups,
  zip_name text not null, object_id uuid not null, version text not null, bytes bigint not null,
  archived_at timestamptz
);
alter table public.trace_backups enable row level security;
alter table public.trace_backup_hashes enable row level security;
alter table public.trace_photo_archives enable row level security;
revoke all on public.trace_backups, public.trace_backup_hashes, public.trace_photo_archives from public,anon,authenticated;
grant all on public.trace_backups, public.trace_backup_hashes, public.trace_photo_archives to service_role;
grant select on public.trace_photo_archives to authenticated;
create policy trace_archive_read on public.trace_photo_archives for select to authenticated using (trace_private.is_active_account());

create view trace_private.receipt_files as
 select arrival_id,photo_path as path,photo_type as kind,id::text as source_id from public.trace_arrival_photos
 union all
 select a.id,a.photo_path,'delivery','legacy-'||a.id from public.trace_arrivals a where a.photo_path is not null
 and not exists(select from public.trace_arrival_photos p where p.arrival_id=a.id and p.photo_path=a.photo_path);

create function public.trace_backup_snapshot(lo date, hi date) returns jsonb language sql stable set search_path='' as $$
 with selected as (select * from public.trace_arrivals where coalesce(delivery_date,(created_at at time zone 'Europe/Rome')::date) between lo and hi),
 productions as (select p.* from public.trace_productions p where exists(select from public.trace_production_arrivals l join selected a on a.id=l.arrival_id where l.production_id=p.id)),
 links as (select l.* from public.trace_production_arrivals l join productions p on p.id=l.production_id),
 refs as (select a.* from public.trace_arrivals a where exists(select from links l where l.arrival_id=a.id) and not exists(select from selected s where s.id=a.id)),
 photos as (select f.*,o.id as object_id,o.version,(o.metadata->>'size')::bigint as bytes,
 (select count(*) from trace_private.receipt_files other where other.path=f.path)>1 as shared,
 ar.zip_name,ar.archived_at from trace_private.receipt_files f join selected a on a.id=f.arrival_id
 left join storage.objects o on o.bucket_id='trace-arrivals' and o.name=f.path
 left join public.trace_photo_archives ar on ar.path=f.path and ar.arrival_id=f.arrival_id and ar.archived_at is not null)
 select jsonb_build_object('arrivals',coalesce((select jsonb_agg(s order by s.delivery_date,s.id) from selected s),'[]'),
 'productions',coalesce((select jsonb_agg(p order by p.id) from productions p),'[]'),
 'links',coalesce((select jsonb_agg(l order by l.production_id,l.arrival_id) from links l),'[]'),
 'refs',coalesce((select jsonb_agg(r order by r.id) from refs r),'[]'),
 'photos',coalesce((select jsonb_agg(f order by f.arrival_id,f.source_id) from photos f),'[]'));
$$;

create function public.trace_backup_record(b uuid, source text, digest text) returns void language sql set search_path='' as $$
 insert into public.trace_backup_hashes values(b,jsonb_build_object(source,digest))
 on conflict (backup_id) do update set hashes=public.trace_backup_hashes.hashes||excluded.hashes
 where not public.trace_backup_hashes.hashes ? source;
$$;

-- Return the current disposition. Claim the exact Storage row under lock only after confirmation.
create function public.trace_backup_check(b uuid, source text, claim boolean) returns text language plpgsql set search_path='' as $$
declare bk public.trace_backups; f jsonb; obj storage.objects; ar public.trace_photo_archives;
begin
 select * into strict bk from public.trace_backups where id=b and complete;
 select x into strict f from jsonb_array_elements(bk.snapshot->'photos') x where x->>'source_id'=source;
 select * into obj from storage.objects where bucket_id='trace-arrivals' and name=f->>'path' for update;
 select * into ar from public.trace_photo_archives where path=f->>'path';
 if ar.archived_at is not null then return 'archiviata'; end if;
 if ar.backup_id is not null and ar.backup_id<>b then return 'in corso in altro backup'; end if;
 if obj.id is null or obj.id::text is distinct from f->>'object_id' or obj.version is null or obj.version is distinct from f->>'version'
 or (obj.metadata->>'size')::bigint is distinct from (f->>'bytes')::bigint then return 'file assente o modificato'; end if;
 if (select count(*) from trace_private.receipt_files where path=obj.name)<>1 or not exists
 (select from trace_private.receipt_files r join public.trace_arrivals a on a.id=r.arrival_id where r.path=obj.name and r.source_id=source and r.kind=f->>'kind'
 and a.id=(f->>'arrival_id')::uuid and coalesce(a.delivery_date,(a.created_at at time zone 'Europe/Rome')::date) between bk.date_from and bk.date_to)
 then return 'riferimento modificato o condiviso'; end if;
 if claim then
 insert into public.trace_photo_archives(path,arrival_id,backup_id,zip_name,object_id,version,bytes)
 values(obj.name,(f->>'arrival_id')::uuid,b,'Trace_'||bk.date_from||'_'||bk.date_to||'_'||b||'.zip',obj.id,obj.version,(f->>'bytes')::bigint)
 on conflict(path) do nothing;
 end if;
 return 'ok';
end; $$;

-- Storage API owns the physical deletion. Its metadata transaction is the final
-- version fence and commits the archive marker atomically with removal.
create function trace_private.finish_archive() returns trigger language plpgsql security definer set search_path='' as $$
declare ar public.trace_photo_archives; source text;
begin
 if old.bucket_id='trace-arrivals' then
 select * into ar from public.trace_photo_archives where path=old.name;
 if found then
 if ar.archived_at is not null or old.id<>ar.object_id or old.version is distinct from ar.version then raise exception 'Versione fotografica diversa'; end if;
 select r.source_id into strict source from trace_private.receipt_files r where r.path=old.name;
 if public.trace_backup_check(ar.backup_id,source,false)<>'ok' then raise exception 'Ricevimento modificato'; end if;
 update public.trace_photo_archives set archived_at=clock_timestamp() where path=old.name;
 end if;
 end if;
 return old;
end; $$;
create trigger trace_finish_archive before delete on storage.objects for each row execute function trace_private.finish_archive();

-- Trace already replaces photographs by uploading to fresh UUID keys. Reserve claimed
-- keys against overwrite/reuse, including a retry racing a completed deletion.
create function trace_private.reserve_archive_key() returns trigger language plpgsql security definer set search_path='' as $$
begin
 if new.bucket_id='trace-arrivals' and exists(select from public.trace_photo_archives where path=new.name)
 and (tg_op='INSERT' or old.version is distinct from new.version or old.name is distinct from new.name or old.metadata is distinct from new.metadata)
 then raise exception 'Percorso fotografico riservato al backup'; end if;
 return new;
end; $$;
create trigger trace_reserve_archive_key before insert or update on storage.objects for each row execute function trace_private.reserve_archive_key();

revoke all on function public.trace_backup_snapshot(date,date), public.trace_backup_record(uuid,text,text), public.trace_backup_check(uuid,text,boolean) from public,anon,authenticated;
grant execute on function public.trace_backup_snapshot(date,date), public.trace_backup_record(uuid,text,text), public.trace_backup_check(uuid,text,boolean) to service_role;
alter function public.trace_backup_snapshot(date,date) security definer;
alter function public.trace_backup_check(uuid,text,boolean) security definer;
create table public.trace_backup_reviews (
 id uuid primary key default gen_random_uuid(), backup_id uuid not null references public.trace_backups,
 reviewer uuid not null, sources jsonb not null, expires_at timestamptz not null default now()+interval '2 hours'
);
alter table public.trace_backup_reviews enable row level security;
revoke all on public.trace_backup_reviews from public,anon,authenticated;
grant all on public.trace_backup_reviews to service_role;

-- Serialize changes to receipt references with a claim on the same object.
create function trace_private.guard_receipt_photo() returns trigger language plpgsql security definer set search_path='' as $$
declare paths text[]; key text;
begin
 if tg_op<>'INSERT' then paths:=array[old.photo_path]; end if;
 if tg_op<>'DELETE' then paths:=array_append(paths,new.photo_path); end if;
 for key in select distinct p from unnest(paths) p where p is not null order by p loop
   perform from storage.objects where bucket_id='trace-arrivals' and name=key for update;
   if exists(select from public.trace_photo_archives where path=key and archived_at is null) then
     raise exception 'Archiviazione in corso. Riprendi con lo stesso ZIP.';
   end if;
   if tg_op<>'DELETE' and new.photo_path=key and exists(select from public.trace_photo_archives where path=key and archived_at is not null)
     and (tg_op='INSERT' or old.photo_path is distinct from new.photo_path) then raise exception 'Foto già archiviata'; end if;
 end loop;
 if tg_op='DELETE' then return old; end if;
 return new;
end; $$;
create trigger trace_guard_photo_ref before insert or update or delete on public.trace_arrival_photos for each row execute function trace_private.guard_receipt_photo();
create trigger trace_guard_legacy_ref before insert or update of photo_path,delivery_date or delete on public.trace_arrivals for each row execute function trace_private.guard_receipt_photo();
