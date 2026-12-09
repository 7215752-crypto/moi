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

ChatGPT у кастомных MCP-коннекторов разрешает только **OAuth** или **No
authentication** — свой заголовок `Authorization` там не вписать. Поэтому
поверх того же токена сделан отдельный OAuth 2.1-слой (authorization code +
PKCE): ChatGPT сам находит и регистрируется на нём через стандартный discovery,
а по факту в конце вы просто вводите тот же ключ на одной экранной форме.

1. Settings → Apps & Connectors → Advanced settings → включить **Developer
   mode** (без него нельзя добавить свой/непроверенный коннектор; пункт меню
   может называться чуть иначе в зависимости от версии приложения).
2. Apps & Connectors → **New connector** (или «Create»/«Add»).
3. **Name**: `MOI Portal` (произвольное).
4. **URL (MCP server URL)**: `https://qxskwitgffjtudnaxczv.supabase.co/functions/v1/portal-mcp`
5. **Authentication**: выбрать **OAuth** (не «No authentication» — тогда
   запросы будут уходить без токена и упрутся в `401`). Client ID/Secret
   оставить пустыми — ChatGPT регистрируется сам (Dynamic Client Registration).
6. Сохранить — ChatGPT откроет окно авторизации с формой **«Подключение MOI
   Portal»**. В поле «Ключ доступа портала» ввести тот же токен из
   `.env.local` (`PORTAL_MCP_TOKEN`) и нажать «Разрешить».
7. В чате включить коннектор `MOI Portal` и задать вопрос.

Технически: ChatGPT ходит на `/.well-known/oauth-authorization-server` →
`/register` → показывает вашу форму на `/authorize` → меняет код на
`/token`. Выданный ChatGPT access_token — это и есть `portal_mcp_token`;
основной MCP-эндпоинт как проверял `Authorization: Bearer`, так и проверяет —
ничего не ослаблено. Подробности в комментариях `supabase/functions/portal-mcp/index.ts`.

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
- **ChatGPT: «Неверный ключ доступа»** на форме авторизации — ввели не тот
  токен; актуальный — в `.env.local` (`PORTAL_MCP_TOKEN`), форму можно
  заполнить заново, ничего не ломается.
- **ChatGPT: «Недопустимый redirect_uri»** — коннектор прислал redirect_uri
  не с домена `chatgpt.com`/`openai.com` (белый список в коде); если OpenAI
  сменит домен для коннекторов, список доменов надо расширить в
  `isAllowedRedirect` (`supabase/functions/portal-mcp/index.ts`).
