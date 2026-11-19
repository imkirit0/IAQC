-- Verified centre visits and automatic attendance (Nov 2026). Additive and idempotent.
-- A visit starts only with a device location and a live selfie. The first visit of an Area Coordinator's day creates
-- their attendance record for that day; later visits that day attach to the same record. Nobody marks attendance by hand.

-- One row per Area Coordinator per calendar day (India time). It exists only because a verified visit was started.
create table if not exists public.attendance (
  id bigint generated always as identity primary key,
  ac_id uuid not null references public.profiles (id),
  day date not null,
  created_at timestamptz not null default now(),
  unique (ac_id, day)
);

create table if not exists public.visits (
  id bigint generated always as identity primary key,
  attendance_id bigint not null references public.attendance (id),
  ac_id uuid not null references public.profiles (id),
  centre_id bigint not null references public.centres (id),
  aso text not null,                 -- the centre's ASO when the visit started
  day date not null,                 -- India date of started_at
  started_at timestamptz not null default now(),  -- server clock, never the device's
  gps_lat double precision not null,
  gps_lng double precision not null,
  gps_accuracy double precision not null,         -- metres
  selfie_path text not null,         -- object in the private 'visits' storage bucket
  status text not null default 'Started' check (status in ('Started', 'Completed')),
  completed_at timestamptz,
  assessment_id bigint references public.assessments (id)
);
create index if not exists visits_day_idx on public.visits (day, ac_id);
-- A centre has at most one visit in progress per coordinator per day: a repeated Start Visit cannot add a second.
create unique index if not exists visits_active_key on public.visits (ac_id, centre_id, day) where status = 'Started';

-- Visit and attendance records are kept for verification: never deleted, and a visit changes only once, when its report is submitted.
create or replace function public.guard_visit() returns trigger language plpgsql as $$
begin
  if tg_op = 'DELETE' then raise exception 'Visit records cannot be deleted'; end if;
  if old.status <> 'Started' or new.status <> 'Completed' or new.completed_at is null
     or (new.id, new.attendance_id, new.ac_id, new.centre_id, new.aso, new.day, new.started_at, new.gps_lat, new.gps_lng, new.gps_accuracy, new.selfie_path)
     is distinct from (old.id, old.attendance_id, old.ac_id, old.centre_id, old.aso, old.day, old.started_at, old.gps_lat, old.gps_lng, old.gps_accuracy, old.selfie_path) then
    raise exception 'A visit record cannot be changed';
  end if;
  return new;
end $$;
drop trigger if exists visits_guard on public.visits;
create trigger visits_guard before update or delete on public.visits
  for each row execute function public.guard_visit();

create or replace function public.block_attendance_change() returns trigger language plpgsql as $$
begin
  raise exception 'Attendance records cannot be changed';
end $$;
drop trigger if exists attendance_immutable on public.attendance;
create trigger attendance_immutable before update or delete on public.attendance
  for each row execute function public.block_attendance_change();

-- Starts a visit and its day's attendance together, or neither: a failed start leaves no attendance behind.
-- The date and time come from the database clock.
create or replace function public.start_visit(p_ac uuid, p_centre bigint, p_aso text, p_lat double precision, p_lng double precision, p_accuracy double precision, p_selfie text)
returns public.visits language plpgsql security definer set search_path = public as $$
declare
  d date := (now() at time zone 'Asia/Kolkata')::date;
  a bigint;
  v public.visits;
begin
  insert into attendance (ac_id, day) values (p_ac, d) on conflict (ac_id, day) do nothing;
  select id into a from attendance where ac_id = p_ac and day = d;
  insert into visits (attendance_id, ac_id, centre_id, aso, day, gps_lat, gps_lng, gps_accuracy, selfie_path)
    values (a, p_ac, p_centre, p_aso, d, p_lat, p_lng, p_accuracy, p_selfie) returning * into v;
  return v;
end $$;
revoke execute on function public.start_visit(uuid, bigint, text, double precision, double precision, double precision, text) from public, anon, authenticated;
grant execute on function public.start_visit(uuid, bigint, text, double precision, double precision, double precision, text) to service_role;

do $$
declare t text;
begin
  foreach t in array array['attendance', 'visits'] loop
    execute format('alter table public.%I enable row level security', t);
    execute format('revoke all on public.%I from anon, authenticated', t);
  end loop;
end $$;

-- Selfies: private bucket with no policies, JPEG only; only the server reads or writes it, and authorised users see them through short-lived signed links.
insert into storage.buckets (id, name, public, file_size_limit, allowed_mime_types) values ('visits', 'visits', false, 2097152, array['image/jpeg']) on conflict (id) do nothing;
