-- Себестоимость из остатков берём и по минусовым строкам (товар продан, а
-- приход не проведён): у iiko сумма там того же знака, что и количество, так
-- что цена единицы верная. Взвешиваем по модулю, чтобы плюс и минус разных
-- складов не гасили друг друга.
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
        select s.product_id, s.snapshot_date, sum(abs(s.sum)) / sum(abs(s.amount)) as unit_cost
        from stock_snapshots s
        where s.amount * s.sum > 0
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
