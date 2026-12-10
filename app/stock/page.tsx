import Link from "next/link";
import { redirect } from "next/navigation";
import { SiteHeader } from "@/components/site-header";
import { requireUser } from "@/lib/auth";
import { formatAmountCell, formatDate, formatMoneyWhole } from "@/lib/format";
import { toNumber, todayMskIso } from "@/lib/dish-sales";
import { loadFoodcostRules } from "@/lib/foodcost";

// Источник в data_loads — см. supabase/functions/iiko-stock-sync/index.ts (SOURCE).
const SOURCE = "iiko_stock_snapshot";

// Значения фильтра «Группа», не являющиеся id корневой группы.
const GROUP_FOOD = "food";
const GROUP_NON_FOOD = "nonfood";
const GROUP_NONE = "none";

type Props = {
  searchParams: Promise<Record<string, string | string[] | undefined>>;
};

type StockSnapshotRow = {
  store_id: string;
  store_name: string;
  product_id: string;
  amount: number | string;
  sum: number | string | null;
};

type IikoProductRow = {
  id: string;
  name: string;
  main_unit: string | null;
  parent_group_id: string | null;
};

type GroupRootRow = {
  group_id: string;
  root_id: string;
  root_name: string;
};

type DataLoadRow = {
  data_date: string;
  loaded_at: string;
  status: string;
  rows_count: number | null;
  error: string | null;
};

type EnrichedRow = {
  storeId: string;
  storeName: string;
  productId: string;
  name: string | null;
  unit: string | null;
  rootId: string | null;
  rootName: string | null;
  amount: number;
  sum: number | null;
};

type StoreGroup = {
  storeId: string;
  storeName: string;
  rows: EnrichedRow[];
  sum: number;
  hasSum: boolean;
};

function firstParam(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

// Русское склонение после числа: 1 — one, 2–4 — few, 5+ (и 11–14) — many.
function pluralizeRu(n: number, one: string, few: string, many: string): string {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return one;
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return few;
  return many;
}

// «Сегодня» по МСК — рестораны и ночная синхронизация живут в этом поясе
// (см. lib/dish-sales.ts, todayMskIso).
function daysAgoLabel(dateIso: string): string {
  const today = todayMskIso();
  const diffDays = Math.round(
    (Date.parse(`${today}T00:00:00Z`) - Date.parse(`${dateIso}T00:00:00Z`)) / 86_400_000,
  );
  if (diffDays === 0) return "сегодня";
  if (diffDays === 1) return "вчера";
  if (diffDays < 0) return "дата в будущем";
  return `${diffDays} ${pluralizeRu(diffDays, "день", "дня", "дней")} назад`;
}

// Остатки — дробные количества в разных единицах (л, кг, шт). До 3 знаков,
// незначащие нули убирает сам Intl.
function formatStockAmount(value: number): string {
  return value.toLocaleString("ru-RU", { maximumFractionDigits: 3 });
}

// PostgREST отдаёт максимум 1000 строк на запрос (серверный потолок проекта),
// .limit(5000) его не поднимает — большие выборки дочитываем постранично.
const PAGE_SIZE = 1000;

type PageResult = { data: unknown; error: { message: string } | null };

async function fetchAllRows<T>(
  what: string,
  build: (from: number, to: number) => PromiseLike<PageResult>,
): Promise<T[]> {
  const all: T[] = [];
  for (let from = 0; ; from += PAGE_SIZE) {
    const { data, error } = await build(from, from + PAGE_SIZE - 1);
    if (error) throw new Error(`Не удалось загрузить ${what}: ${error.message}`);
    const page = (data ?? []) as T[];
    all.push(...page);
    if (page.length < PAGE_SIZE) return all;
  }
}

export default async function StockPage({ searchParams }: Props) {
  const query = await searchParams;
  const { supabase, profile } = await requireUser();

  // Пока только owner/accountant (как договорились для этапа 1 ТЗ-FIN-ANALYTICS);
  // RLS на stock_snapshots/iiko_stores/data_loads и так не отдаст данные
  // менеджеру, но страницу всё равно уводим явно, по образцу admin/import.
  if (!["owner", "accountant"].includes(profile.role)) {
    redirect("/dashboard");
  }

  const [lastLoadResult, okLoadsResult, products, groupRoots, rules] = await Promise.all([
    supabase
      .from("data_loads")
      .select("data_date, loaded_at, status, rows_count, error")
      .eq("source", SOURCE)
      .order("loaded_at", { ascending: false })
      .limit(1)
      .maybeSingle(),
    supabase
      .from("data_loads")
      .select("data_date")
      .eq("source", SOURCE)
      .eq("status", "ok")
      .order("data_date", { ascending: false })
      .limit(200),
    fetchAllRows<IikoProductRow>("справочник товаров", (from, to) =>
      supabase
        .from("iiko_products")
        .select("id, name, main_unit, parent_group_id")
        .order("id")
        .range(from, to),
    ),
    fetchAllRows<GroupRootRow>("группы товаров", (from, to) =>
      supabase
        .from("iiko_product_group_roots")
        .select("group_id, root_id, root_name")
        .order("group_id")
        .range(from, to),
    ),
    loadFoodcostRules(supabase),
  ]);

  if (lastLoadResult.error) {
    throw new Error(`Не удалось загрузить журнал загрузок: ${lastLoadResult.error.message}`);
  }
  if (okLoadsResult.error) {
    throw new Error(`Не удалось загрузить список дат снимков: ${okLoadsResult.error.message}`);
  }

  const lastLoad = lastLoadResult.data as DataLoadRow | null;

  // Даты снимков — из журнала загрузок (успешные), а не DISTINCT по
  // stock_snapshots: снимки хранятся ~182 дня, это может быть сотни тысяч
  // строк, а журнал загрузок — компактный и для этого как раз предназначен.
  const availableDates = Array.from(
    new Set(
      ((okLoadsResult.data ?? []) as { data_date: string }[]).map((row) => row.data_date),
    ),
  );

  const dateParam = firstParam(query.date);
  const selectedDate: string | null =
    dateParam && availableDates.includes(dateParam) ? dateParam : availableDates[0] ?? null;

  const rootByGroup = new Map(groupRoots.map((row) => [row.group_id, row]));
  const productMap = new Map<
    string,
    { name: string; unit: string | null; rootId: string | null; rootName: string | null }
  >();
  for (const product of products) {
    const root = product.parent_group_id ? rootByGroup.get(product.parent_group_id) : undefined;
    productMap.set(product.id, {
      name: product.name,
      unit: product.main_unit ?? null,
      rootId: root?.root_id ?? null,
      rootName: root?.root_name ?? null,
    });
  }

  const lastLoadedAt = lastLoad
    ? new Intl.DateTimeFormat("ru-RU", {
        day: "2-digit",
        month: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        timeZone: "Europe/Moscow",
      }).format(new Date(lastLoad.loaded_at))
    : null;

  let enrichedRows: EnrichedRow[] = [];
  if (selectedDate) {
    const snapshotRows = await fetchAllRows<StockSnapshotRow>("остатки", (from, to) =>
      supabase
        .from("stock_snapshots")
        .select("store_id, store_name, product_id, amount, sum")
        .eq("snapshot_date", selectedDate)
        .order("store_id")
        .order("product_id")
        .range(from, to),
    );

    enrichedRows = snapshotRows.map((row) => {
      const product = productMap.get(row.product_id);
      return {
        storeId: row.store_id,
        storeName: row.store_name,
        productId: row.product_id,
        name: product?.name ?? null,
        unit: product?.unit ?? null,
        rootId: product?.rootId ?? null,
        rootName: product?.rootName ?? null,
        amount: toNumber(row.amount),
        sum: row.sum === null ? null : toNumber(row.sum),
      };
    });
  }

  // Список складов для фильтра — из самого снимка выбранной даты (не из
  // iiko_stores): так в списке только то, что реально есть в этих данных,
  // даже если справочник складов когда-нибудь разойдётся со снимком.
  const storesForSelect = Array.from(
    new Map(enrichedRows.map((row) => [row.storeId, row.storeName])).entries(),
  )
    .map(([id, name]) => ({ id, name }))
    .sort((a, b) => a.name.localeCompare(b.name, "ru"));

  const storeParam = firstParam(query.store);
  const selectedStore = storesForSelect.find((store) => store.id === storeParam) ?? null;
  const selectedStoreId = selectedStore?.id ?? null;

  const storeRows = selectedStoreId
    ? enrichedRows.filter((row) => row.storeId === selectedStoreId)
    : enrichedRows;

  // Фильтр «Группа»: корневые группы iiko, которые есть в выбранном складе, и
  // два сводных пункта «продукты / не продукты» по списку из app_rules.
  const groupsForSelect = Array.from(
    new Map(
      storeRows
        .filter((row) => row.rootId !== null)
        .map((row) => [row.rootId as string, row.rootName as string]),
    ).entries(),
  )
    .map(([id, name]) => ({ id, name }))
    .sort((a, b) => a.name.localeCompare(b.name, "ru"));
  const hasUngrouped = storeRows.some((row) => row.rootId === null);

  const groupParam = firstParam(query.group) ?? "";
  const selectedGroup =
    groupParam === GROUP_FOOD ||
    groupParam === GROUP_NON_FOOD ||
    (groupParam === GROUP_NONE && hasUngrouped) ||
    groupsForSelect.some((group) => group.id === groupParam)
      ? groupParam
      : "";
  const selectedGroupName =
    selectedGroup === GROUP_FOOD
      ? "только продукты"
      : selectedGroup === GROUP_NON_FOOD
        ? "всё, кроме продуктов"
        : selectedGroup === GROUP_NONE
          ? "без группы"
          : (groupsForSelect.find((group) => group.id === selectedGroup)?.name ?? null);

  const isNonFood = (row: EnrichedRow) =>
    row.rootId !== null && rules.nonFoodGroupIds.has(row.rootId);
  const scopeRows = !selectedGroup
    ? storeRows
    : storeRows.filter((row) => {
        if (selectedGroup === GROUP_FOOD) return !isNonFood(row);
        if (selectedGroup === GROUP_NON_FOOD) return isNonFood(row);
        if (selectedGroup === GROUP_NONE) return row.rootId === null;
        return row.rootId === selectedGroup;
      });

  // Метрики считаем по scope (дата + склад + группа) до поиска — как на
  // /analytics, чтобы карточки сверху не «прыгали» при вводе текста в поиск.
  const searchText = (firstParam(query.q) ?? "").trim();
  const searchLower = searchText.toLowerCase();
  const filteredRows = searchLower
    ? scopeRows.filter((row) => (row.name ?? row.productId).toLowerCase().includes(searchLower))
    : scopeRows;

  const storesCount = new Set(scopeRows.map((row) => row.storeId)).size;
  const itemsCount = scopeRows.length;
  const sumKnownRows = scopeRows.filter(
    (row): row is EnrichedRow & { sum: number } => row.sum !== null,
  );
  const hasSum = sumKnownRows.length > 0;
  const totalSum = sumKnownRows.reduce((acc, row) => acc + row.sum, 0);

  // Группировка по складу со сворачиванием — простой способ не рисовать
  // 2500+ строк разом: каждый склад — свой <details>, в среднем ~190 строк
  // на склад. Разворачиваем автоматически, когда пользователь уже сузил
  // выборку (выбрал склад или что-то ищет) — тогда результат и так небольшой.
  const groupsMap = new Map<string, StoreGroup>();
  for (const row of filteredRows) {
    let group = groupsMap.get(row.storeId);
    if (!group) {
      group = { storeId: row.storeId, storeName: row.storeName, rows: [], sum: 0, hasSum: false };
      groupsMap.set(row.storeId, group);
    }
    group.rows.push(row);
    if (row.sum !== null) {
      group.sum += row.sum;
      group.hasSum = true;
    }
  }
  const groups = Array.from(groupsMap.values())
    .map((group) => ({
      ...group,
      rows: [...group.rows].sort((a, b) =>
        (a.name ?? a.productId).localeCompare(b.name ?? b.productId, "ru"),
      ),
    }))
    .sort((a, b) => a.storeName.localeCompare(b.storeName, "ru"));

  const defaultOpen =
    Boolean(selectedStoreId) || searchLower.length > 0 || Boolean(selectedGroup);

  return (
    <div className="app-shell">
      <SiteHeader profile={profile} />

      <main className="page-container">
        <nav className="breadcrumbs">
          <Link href="/dashboard">Дашборд</Link>
          <span>/</span>
          <strong>Склад</strong>
        </nav>

        <section className="analytics-header">
          <div>
            <h1>Склад</h1>
            <p className="muted">
              {selectedDate
                ? `Остатки по складам из iiko: снимок на ${formatDate(selectedDate)}${
                    selectedStore ? ` · ${selectedStore.name}` : " · все склады"
                  }${selectedGroupName ? ` · ${selectedGroupName}` : ""}`
                : "Остатки по складам из iiko."}
            </p>
          </div>
        </section>

        {lastLoad ? (
          <div className={`notice ${lastLoad.status === "ok" ? "success" : "error"}`}>
            <strong>
              {lastLoad.status === "ok" ? "Остатки загружены." : "Ошибка ночной загрузки остатков."}
            </strong>{" "}
            Снимок за {formatDate(lastLoad.data_date)}, синхронизация {lastLoadedAt} МСК
            {lastLoad.status === "ok"
              ? `, ${formatAmountCell(lastLoad.rows_count ?? 0)} строк.`
              : `: ${lastLoad.error ?? "неизвестная ошибка"}.`}
          </div>
        ) : (
          <div className="notice warn">
            Журнал загрузок пуст — ночная синхронизация остатков ещё не выполнялась.
          </div>
        )}

        {!selectedDate ? (
          <section className="content-card">
            <div className="empty-state">
              Нет загруженных снимков остатков. Ночная синхронизация подтянет данные
              автоматически — загляните на эту страницу позже.
            </div>
          </section>
        ) : (
          <>
            <section className="analytics-toolbar">
              <form
                key={`${selectedDate}|${selectedStoreId ?? "all"}|${selectedGroup}|${searchText}`}
                className="analytics-filter-inline"
                method="get"
                action="/stock"
              >
                <select name="date" defaultValue={selectedDate} aria-label="Дата снимка">
                  {availableDates.map((date) => (
                    <option key={date} value={date}>
                      {formatDate(date)}
                    </option>
                  ))}
                </select>
                <select name="store" defaultValue={selectedStoreId ?? ""} aria-label="Склад">
                  <option value="">Все склады</option>
                  {storesForSelect.map((store) => (
                    <option key={store.id} value={store.id}>
                      {store.name}
                    </option>
                  ))}
                </select>
                <select name="group" defaultValue={selectedGroup} aria-label="Группа">
                  <option value="">Все группы</option>
                  <option value={GROUP_FOOD}>Только продукты (еда и напитки)</option>
                  <option value={GROUP_NON_FOOD}>Всё, кроме продуктов</option>
                  <optgroup label="Группы iiko">
                    {groupsForSelect.map((group) => (
                      <option key={group.id} value={group.id}>
                        {group.name}
                      </option>
                    ))}
                    {hasUngrouped && <option value={GROUP_NONE}>Без группы</option>}
                  </optgroup>
                </select>
                <input
                  className="form-input"
                  type="text"
                  name="q"
                  placeholder="Найти товар"
                  defaultValue={searchText}
                />
                <button type="submit" className="action-button primary">
                  Показать
                </button>
              </form>
            </section>

            <section className="metric-grid four">
              <article className="metric-card">
                <span>Дата снимка</span>
                <strong className="metric-date">{formatDate(selectedDate)}</strong>
                <small>{daysAgoLabel(selectedDate)}</small>
              </article>
              <article className="metric-card">
                <span>Позиций</span>
                <strong>{formatAmountCell(itemsCount)}</strong>
                <small>
                  строк в снимке{selectedStoreId ? " по складу" : ""}
                  {selectedGroup ? " и группе" : ""}
                </small>
              </article>
              <article className="metric-card">
                <span>Складов</span>
                <strong>{storesCount}</strong>
                <small>
                  {selectedStoreId
                    ? `выбран один из ${storesForSelect.length}`
                    : "все склады на эту дату"}
                </small>
              </article>
              <article className="metric-card">
                <span>Общая сумма</span>
                <strong className="metric-money">{hasSum ? formatMoneyWhole(totalSum) : "—"}</strong>
                <small>
                  {!hasSum
                    ? "сумма не загружена"
                    : sumKnownRows.length < itemsCount
                      ? `по ${formatAmountCell(sumKnownRows.length)} из ${formatAmountCell(itemsCount)} позиций`
                      : "по учётным ценам iiko"}
                </small>
              </article>
            </section>

            {groups.length === 0 ? (
              <section className="content-card">
                <div className="empty-state">
                  {searchText
                    ? `Ничего не найдено по запросу «${searchText}».`
                    : selectedGroup
                      ? "На выбранную дату, склад и группу позиций нет."
                      : "На выбранную дату и склад позиций нет."}
                </div>
              </section>
            ) : (
              <div className="stock-groups">
                {groups.map((group) => (
                  <details key={group.storeId} className="stock-group" open={defaultOpen}>
                    <summary>
                      <span>{group.storeName}</span>
                      <span className="stock-group-stats">
                        {formatAmountCell(group.rows.length)}{" "}
                        {pluralizeRu(group.rows.length, "позиция", "позиции", "позиций")}
                        {group.hasSum ? ` · ${formatMoneyWhole(group.sum)}` : ""}
                        <span className="stock-group-caret" aria-hidden="true">
                          ▾
                        </span>
                      </span>
                    </summary>
                    <div className="payroll-table-wrap">
                      <table className="payroll-table">
                        <thead>
                          <tr>
                            <th>Товар</th>
                            <th className="numeric">Количество</th>
                            <th className="numeric">Сумма</th>
                          </tr>
                        </thead>
                        <tbody>
                          {group.rows.map((row) => (
                            <tr key={row.productId}>
                              <td>
                                {row.name ?? <span className="dim">Без названия</span>}
                                {!row.name && (
                                  <>
                                    <br />
                                    <small className="dim">{row.productId}</small>
                                  </>
                                )}
                              </td>
                              <td className={`numeric${row.amount < 0 ? " neg" : ""}`}>
                                {formatStockAmount(row.amount)}
                                {row.unit ? <span className="dim"> {row.unit}</span> : null}
                              </td>
                              <td
                                className={`numeric money-cell${
                                  row.sum !== null && row.sum < 0 ? " neg" : ""
                                }`}
                              >
                                {row.sum === null ? "—" : formatMoneyWhole(row.sum)}
                              </td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    </div>
                  </details>
                ))}
              </div>
            )}
          </>
        )}
      </main>
    </div>
  );
}
