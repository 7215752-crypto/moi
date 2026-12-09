# Подключение MCP-сервера portal-mcp (ChatGPT / Claude)

Edge Function `portal-mcp` отдаёт данные портала по протоколу MCP (Streamable
HTTP), поэтому ChatGPT и Claude можно подключить к ней как к инструменту и
спрашивать про рестораны обычными словами — без SQL и без захода в портал.

**v1 — только чтение.** Зарплаты, ставки и любые персональные данные
сотрудников функция не отдаёт и не видит — это осознанное ограничение
владельца на первую версию. Доступны только остатки по складам, продажи
блюд и журнал загрузок данных.

## Эндпоинт

- URL: `https://qxskwitgffjtudnaxczv.supabase.co/functions/v1/portal-mcp`
- Заголовок авторизации: `Authorization: Bearer <токен>`
- Токен лежит в `redman-payroll-portal/.env.local` в переменной
  `PORTAL_MCP_TOKEN` (файл в `.gitignore`, в git не попадает) и в Supabase
  Vault под именем `portal_mcp_token`. Без правильного токена функция
  отвечает `401`.

## Подключение в ChatGPT

1. Settings → Apps & Connectors → Advanced settings → включить **Developer
   mode** (без него нельзя добавить свой/непроверенный коннектор; пункт меню
   может называться чуть иначе в зависимости от версии приложения).
2. Apps & Connectors → **New connector** (или «Create»/«Add»).
3. **Name**: `MOI Portal` (произвольное).
4. **URL (MCP server URL)**: `https://qxskwitgffjtudnaxczv.supabase.co/functions/v1/portal-mcp`
5. **Authentication**: выбрать вариант с заголовком (Custom header / API key)
   и указать заголовок `Authorization` со значением `Bearer <токен из .env.local>`
   (слово `Bearer`, пробел, сам токен).
6. Сохранить. В чате нажать на значок инструментов/коннекторов, включить
   `MOI Portal` и задать вопрос.

## Подключение в Claude

1. Settings → **Connectors** → **Add custom connector**.
2. URL: тот же `https://qxskwitgffjtudnaxczv.supabase.co/functions/v1/portal-mcp`.
3. Заголовок: `Authorization`, значение `Bearer <токен из .env.local>`.
4. Сохранить, в чате включить коннектор (значок инструментов → portal-mcp) и
   задать вопрос.

## Инструменты

| Инструмент | Параметры | Что возвращает |
|---|---|---|
| `list_restaurants` | — | Рестораны MOI Group и их склады в iiko |
| `stock` | `date?`, `store?` | Остатки по складам: итоги по каждому складу и топ-50 позиций по сумме |
| `stock_product` | `query` | Поиск товара по части названия, остатки по складам |
| `sales` | `from`, `to`, `restaurant?` | Продажи блюд за период: итоги и топ-20 блюд по выручке |
| `data_freshness` | — | Когда и что последний раз загружалось в базу, статусы |

## Примеры вопросов

- «Сколько остатков на складе кухня BMB?»
- «Топ блюд за неделю в Pastrama» (или «...за июль» — любой период, который
  понятен модели)
- «Когда последняя загрузка данных?»

## Если что-то не работает

- **401 Unauthorized** — проверьте заголовок `Authorization`: должно быть
  ровно `Bearer <токен>` (без кавычек, с одним пробелом), и токен должен
  совпадать с `.env.local`.
- **Остатков/продаж нет за нужную дату** — ночная синхронизация остатков
  (`iiko-stock-sync`) обновляет один снимок за вчера; продажи блюд
  (`dish_sales_daily`) загружаются вручную кнопкой «Обновить из iiko» на
  странице `/analytics` — если за период кнопку давно не нажимали, данных
  не будет. Инструмент `data_freshness` показывает, когда что грузилось.
- **Нужно сменить токен** — в Supabase SQL editor:
  `select vault.create_secret('<новый токен>', 'portal_mcp_token', 'ротация токена');`
  (функция берёт самый свежий секрет с этим именем), затем обновить
  `PORTAL_MCP_TOKEN` в `.env.local` и в настройках коннектора ChatGPT/Claude.
