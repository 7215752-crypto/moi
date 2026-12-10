-- ТЗ-FIN-ANALYTICS, этап 1, пакет №3: связка складов iiko с ресторанами
-- портала. Колонка iiko_stores.business_unit_id уже создана в пакете №1
-- (fin_analytics_data_foundation) — здесь только её заполнение по ключевым
-- словам в названии склада (у iiko нет отдельного поля "ресторан" у склада).
--
-- Правила (ключевые слова без учёта регистра):
--   bmb / bloody mary / bloody        -> BLOODY_MARY
--   brisket / брискет                 -> BRISKET (включая отдельный склад
--                                        временного хранения — его имя
--                                        содержит "БРИСКЕТ")
--   pastrama / пастрама               -> PASTRAMA
-- business_unit_id ссылается на business_units.id через подзапрос по code —
-- без хардкода конкретных uuid.

alter table public.iiko_stores
    add column if not exists business_unit_id uuid references public.business_units(id);

update public.iiko_stores
set business_unit_id = (select id from public.business_units where code = 'BLOODY_MARY')
where business_unit_id is null
  and (name ilike '%bmb%' or name ilike '%bloody mary%' or name ilike '%bloody%');

update public.iiko_stores
set business_unit_id = (select id from public.business_units where code = 'BRISKET')
where business_unit_id is null
  and (name ilike '%brisket%' or name ilike '%брискет%');

update public.iiko_stores
set business_unit_id = (select id from public.business_units where code = 'PASTRAMA')
where business_unit_id is null
  and (name ilike '%pastrama%' or name ilike '%пастрама%');
