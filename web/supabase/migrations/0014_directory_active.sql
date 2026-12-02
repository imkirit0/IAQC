-- Directory entries (trainers, placement officers) can be marked inactive instead of being removed.
-- An Area Coordinator's status change travels through directory_changes like any other edit.
alter table public.directory add column if not exists active boolean not null default true;
alter table public.directory_changes add column if not exists active boolean not null default true;
