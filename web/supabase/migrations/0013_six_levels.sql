-- Risk levels go from three colours to six (worst to best): Dark Red, Red, Yellow, Light Yellow, Green, Light Green.
-- Decisions already recorded as Green / Yellow / Red keep their name.
alter table public.reviews drop constraint if exists reviews_set_category_check;
alter table public.reviews add constraint reviews_set_category_check check (set_category in
  ('Dark Red', 'Red', 'Yellow', 'Light Yellow', 'Green', 'Light Green'));
