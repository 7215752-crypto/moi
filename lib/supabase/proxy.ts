import { createServerClient } from "@supabase/ssr";
import { NextResponse, type NextRequest } from "next/server";

export async function updateSession(request: NextRequest) {
  let response = NextResponse.next({ request });

  const supabase = createServerClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY!,
    {
      cookies: {
        getAll() {
          return request.cookies.getAll();
        },
        setAll(cookiesToSet) {
          cookiesToSet.forEach(({ name, value }) =>
            request.cookies.set(name, value),
          );

          response = NextResponse.next({ request });

          cookiesToSet.forEach(({ name, value, options }) =>
            response.cookies.set(name, value, options),
          );
        },
      },
    },
  );

  const { data } = await supabase.auth.getUser();
  const isAuthenticated = Boolean(data.user);
  const pathname = request.nextUrl.pathname;
  const isLoginPage = pathname.startsWith("/login");
  // Страница установки пароля по приглашению: токены приходят в #hash,
  // сессии в cookie ещё нет — пускаем без авторизации.
  const isSetPasswordPage = pathname.startsWith("/auth/set-password");
  // Страница ввода ключа для OAuth-подключения ChatGPT к MCP-серверу
  // (portal-mcp/docs/MCP-CONNECT.md): её открывает ChatGPT до всякого входа
  // в портал, авторизация там своя (ключ MCP, не портала) — пускаем без сессии.
  const isMcpAuthPage = pathname.startsWith("/mcp-auth");
  const isPublicAsset = pathname.startsWith("/_next") || pathname === "/favicon.ico";

  if (!isAuthenticated && !isLoginPage && !isSetPasswordPage && !isMcpAuthPage && !isPublicAsset) {
    const url = request.nextUrl.clone();
    url.pathname = "/login";
    url.searchParams.set("next", pathname);
    return NextResponse.redirect(url);
  }

  if (isAuthenticated && isLoginPage) {
    const url = request.nextUrl.clone();
    url.pathname = "/dashboard";
    url.search = "";
    return NextResponse.redirect(url);
  }

  return response;
}
