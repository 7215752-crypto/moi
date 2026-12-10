-- Этап 2 (фудкост), шаг 3: цена ингредиента за период из приходов iiko.
--
-- Цена — за основную единицу (кг/л/шт), с НДС: так же iiko оценивает остатки,
-- поэтому расчётный и фактический фудкост считаются в одних деньгах.
-- Источник по порядку:
--   period  — средневзвешенная цена приходов за период;
--   earlier — цена последнего дня прихода до периода;
--   stock   — себестоимость остатка iiko из ближайшего к периоду снимка
--             (история приходов в базе короткая);
--   later   — первый приход после периода.
-- Берутся только проведённые накладные и строки с суммой больше нуля. Цены
-- общие для всех ресторанов (одно юрлицо, одни поставщики).
create or replace function public.foodcost_ingredient_prices(p_from date, p_to date)
returns table (product_id text, price numeric, price_source text, price_date date)
language sql
stable
security invoker
set search_path = public
as $$
    with daily as (
        select l.product_id, d.doc_date, sum(l.sum) as total, sum(l.amount) as qty
        from purchase_docs d
        join purchase_lines l on l.doc_id = d.id
        where d.status = 'PROCESSED' and l.amount > 0 and l.sum > 0
        group by l.product_id, d.doc_date
    ),
    stock_daily as (
        select s.product_id, s.snapshot_date, sum(s.sum) / sum(s.amount) as unit_cost
        from stock_snapshots s
        where s.amount > 0 and s.sum > 0
        group by s.product_id, s.snapshot_date
    ),
    candidates as (
        select d.product_id, sum(d.total) / sum(d.qty) as price,
               'period'::text as price_source, max(d.doc_date) as price_date, 1 as rank
        from daily d
        where d.doc_date between p_from and p_to
        group by d.product_id
        union all
        (select distinct on (d.product_id) d.product_id, d.total / d.qty, 'earlier', d.doc_date, 2
         from daily d
         where d.doc_date < p_from
         order by d.product_id, d.doc_date desc)
        union all
        (select distinct on (s.product_id) s.product_id, s.unit_cost, 'stock', s.snapshot_date, 3
         from stock_daily s
         order by s.product_id, abs(s.snapshot_date - p_to))
        union all
        (select distinct on (d.product_id) d.product_id, d.total / d.qty, 'later', d.doc_date, 4
         from daily d
         where d.doc_date > p_to
         order by d.product_id, d.doc_date)
    )
    select distinct on (c.product_id) c.product_id, c.price, c.price_source, c.price_date
    from candidates c
    order by c.product_id, c.rank;
$$;

revoke all on function public.foodcost_ingredient_prices(date, date) from public, anon;
grant execute on function public.foodcost_ingredient_prices(date, date) to authenticated, service_role;
