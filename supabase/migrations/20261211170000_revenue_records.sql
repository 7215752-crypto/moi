-- Дневная выручка против исторического максимума: строка на каждый ресторан
-- плюс сетевая строка с business_unit_id null (grouping sets).
-- Вызывается только ночным генератором news-digest под service_role.
create or replace function public.daily_revenue_history(p_day date)
returns table (
  business_unit_id uuid,
  revenue numeric,
  best_revenue numeric,
  best_date date,
  history_days integer
)
language sql
stable
security invoker
set search_path = public
as $$
  with daily as (
    select
      s.business_unit_id,
      s.sale_date,
      coalesce(sum(s.revenue), 0) as revenue
    from public.dish_sales_daily s
    where s.sale_date <= p_day
    group by grouping sets (
      (s.business_unit_id, s.sale_date),
      (s.sale_date)
    )
  ),
  ranked_history as (
    select
      d.*,
      count(*) over (partition by d.business_unit_id)::integer as history_days,
      row_number() over (
        partition by d.business_unit_id order by d.revenue desc, d.sale_date asc
      ) as rank
    from daily d
    where d.sale_date < p_day
  ),
  scopes as (
    select u.id as business_unit_id from public.business_units u
    union all
    select null::uuid
  )
  select
    scope.business_unit_id,
    today.revenue,
    best.revenue,
    best.sale_date,
    coalesce(best.history_days, 0)
  from scopes scope
  left join daily today
    on today.sale_date = p_day
    and today.business_unit_id is not distinct from scope.business_unit_id
  left join ranked_history best
    on best.rank = 1
    and best.business_unit_id is not distinct from scope.business_unit_id;
$$;

revoke execute on function public.daily_revenue_history(date) from public, anon, authenticated;
grant execute on function public.daily_revenue_history(date) to service_role;
