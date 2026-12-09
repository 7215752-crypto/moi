// Страница ввода ключа для OAuth-подключения ChatGPT к MCP-серверу портала
// (Edge Function portal-mcp, см. docs/MCP-CONNECT.md). ChatGPT не умеет
// подключать кастомные коннекторы с произвольным Bearer-заголовком — только
// OAuth или без авторизации, поэтому эта страница встроена в стандартный
// authorization_code-флоу: ChatGPT приводит владельца сюда (authorization_endpoint
// из discovery указывает прямо на этот URL), владелец вводит тот же ключ,
// что лежит в portal-mcp/.env.local (PORTAL_MCP_TOKEN) и в Supabase Vault
// (portal_mcp_token), форма отправляет его на сам Edge Function (не на сервер
// портала — ключ MCP никогда не проверяется и не хранится в коде портала).
//
// ПУБЛИЧНАЯ страница: ChatGPT открывает её до всякого входа в портал, поэтому
// requireUser() здесь нет, а proxy.ts (lib/supabase/proxy.ts) явно пускает
// /mcp-auth без сессии — это не вход в портал, это отдельный секрет MCP.

type Props = {
  searchParams: Promise<{
    response_type?: string;
    client_id?: string;
    redirect_uri?: string;
    state?: string;
    code_challenge?: string;
    code_challenge_method?: string;
    scope?: string;
    error?: string;
  }>;
};

const AUTHORIZE_ENDPOINT =
  "https://qxskwitgffjtudnaxczv.supabase.co/functions/v1/portal-mcp/authorize";

export const dynamic = "force-dynamic";

export default async function McpAuthPage({ searchParams }: Props) {
  const q = await searchParams;

  return (
    <main style={{ maxWidth: 440, margin: "64px auto", padding: "0 20px" }}>
      <section className="content-card">
        <h1 style={{ marginTop: 0 }}>Подключение MOI Portal</h1>
        <p className="muted">
          Приложение запрашивает доступ к данным портала только для чтения
          (остатки по складам, продажи блюд, рестораны). Зарплаты и личные
          данные сотрудников не передаются.
        </p>

        {q.error ? (
          <div className="notice error" role="alert">
            Неверный ключ доступа. Попробуйте снова.
          </div>
        ) : null}

        <form
          method="POST"
          action={AUTHORIZE_ENDPOINT}
          style={{ display: "grid", gap: 14, marginTop: 18 }}
        >
          <label style={{ display: "grid", gap: 6 }}>
            <span>Ключ доступа портала</span>
            <input
              type="password"
              name="key"
              className="form-input"
              autoFocus
              autoComplete="off"
              required
            />
          </label>

          <input type="hidden" name="response_type" value={q.response_type ?? "code"} />
          <input type="hidden" name="client_id" value={q.client_id ?? ""} />
          <input type="hidden" name="redirect_uri" value={q.redirect_uri ?? ""} />
          <input type="hidden" name="state" value={q.state ?? ""} />
          <input type="hidden" name="code_challenge" value={q.code_challenge ?? ""} />
          <input
            type="hidden"
            name="code_challenge_method"
            value={q.code_challenge_method ?? ""}
          />
          <input type="hidden" name="scope" value={q.scope ?? ""} />

          <button type="submit" className="action-button primary">
            Разрешить
          </button>
        </form>
      </section>
    </main>
  );
}
