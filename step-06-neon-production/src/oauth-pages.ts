import type { createAuth } from "./auth";

type Auth = ReturnType<typeof createAuth>;
const MAX_OAUTH_QUERY_LENGTH = 8_192;
const TRUSTED_OAUTH_CALLBACK_ORIGINS = [
  "https://claude.ai",
  "https://chatgpt.com",
] as const;

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (character) => {
    switch (character) {
      case "&": return "&amp;";
      case "<": return "&lt;";
      case ">": return "&gt;";
      case '"': return "&quot;";
      default: return "&#39;";
    }
  });
}

function pageResponse(
  request: Request,
  body: string,
  status = 200,
  extraHeaders?: HeadersInit,
  extraFormActionOrigins: readonly string[] = [],
): Response {
  const headers = new Headers(extraHeaders);
  const formActionOrigins = [new URL(request.url).origin, ...extraFormActionOrigins].join(" ");
  headers.set("content-type", "text/html; charset=utf-8");
  headers.set("cache-control", "no-store");
  headers.set("x-content-type-options", "nosniff");
  headers.set("referrer-policy", "no-referrer");
  headers.set("x-frame-options", "DENY");
  headers.set(
    "content-security-policy",
    `default-src 'none'; form-action ${formActionOrigins}; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; script-src 'none'; style-src 'none'`,
  );
  return new Response(body, { status, headers });
}

function redirectResponse(location: string, cookies: string[] = []): Response {
  const headers = new Headers({
    location,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "x-frame-options": "DENY",
    "content-security-policy": "default-src 'none'; base-uri 'none'; frame-ancestors 'none'",
  });
  for (const cookie of cookies) headers.append("set-cookie", cookie);
  return new Response(null, { status: 303, headers });
}

/** Preserve the OAuth server's signed query without interpreting or rebuilding it. */
function validOAuthQuery(raw: string, origin: string): boolean {
  if (!raw || raw.length > MAX_OAUTH_QUERY_LENGTH) return false;
  const query = new URLSearchParams(raw);
  const expiresAt = Number(query.get("exp"));
  const resources = query.getAll("resource");
  const scopes = query.get("scope")?.split(/\s+/) ?? [];

  return Boolean(
    query.get("sig") &&
    Number.isSafeInteger(expiresAt) && expiresAt > Math.floor(Date.now() / 1000) &&
    query.get("client_id") &&
    query.get("redirect_uri") &&
    query.get("response_type") === "code" &&
    query.get("code_challenge") &&
    query.get("code_challenge_method") === "S256" &&
    resources.includes(`${origin}/mcp`) &&
    scopes.includes("mcp:access"),
  );
}

function signInHtml(oauthQuery: string, error = ""): string {
  const escapedQuery = escapeHtml(oauthQuery);
  const escapedError = error ? `<p role="alert">${escapeHtml(error)}</p>` : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Sign in</title></head><body><main><h1>Sign in to continue</h1><p>Sign in or create an account to continue connecting your MCP client.</p>${escapedError}<form method="post" action="/sign-in"><input type="hidden" name="oauth_query" value="${escapedQuery}"><label>Name (for a new account)<input name="name" autocomplete="name" maxlength="120"></label><label>Email<input name="email" type="email" autocomplete="username" maxlength="254" required></label><label>Password<input name="password" type="password" autocomplete="current-password" maxlength="128" required></label><button type="submit" name="mode" value="signin">Sign in</button><button type="submit" name="mode" value="signup">Create account</button></form></main></body></html>`;
}

function consentHtml(oauthQuery: string, error = ""): string {
  const escapedQuery = escapeHtml(oauthQuery);
  const escapedError = error ? `<p role="alert">${escapeHtml(error)}</p>` : "";
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Approve access</title></head><body><main><h1>Approve MCP access?</h1><p>This connection requests the MCP access permission for your signed-in account. Approve only if you intended to connect this client.</p>${escapedError}<form method="post" action="/consent"><input type="hidden" name="oauth_query" value="${escapedQuery}"><button type="submit" name="decision" value="deny">Cancel</button><button type="submit" name="decision" value="approve">Approve</button></form></main></body></html>`;
}

function consentPageResponse(request: Request, body: string, status = 200): Response {
  // Chrome applies form-action to the consent POST's 303 redirect too. OAuth
  // clients return to these exact, trusted HTTPS callback origins after consent.
  return pageResponse(request, body, status, undefined, TRUSTED_OAUTH_CALLBACK_ORIGINS);
}

function currentUrl(request: Request): URL {
  return new URL(request.url);
}

export function isSameOriginPost(request: Request, origin: string): boolean {
  const requestOrigin = request.headers.get("origin");
  const fetchSite = request.headers.get("sec-fetch-site");
  if (requestOrigin === origin) return !fetchSite || fetchSite === "same-origin";

  // Some embedded browsers send an opaque Origin for a same-origin top-level form.
  // Fetch Metadata must still prove a same-origin document navigation; cross-site
  // and ordinary script requests with an opaque Origin remain rejected.
  return requestOrigin === "null" &&
    fetchSite === "same-origin" &&
    request.headers.get("sec-fetch-mode") === "navigate" &&
    request.headers.get("sec-fetch-dest") === "document";
}

function signedQueryFromUrl(url: URL): string | null {
  const query = url.search.slice(1);
  return validOAuthQuery(query, url.origin) ? query : null;
}

async function readForm(request: Request): Promise<FormData | null> {
  const contentType = request.headers.get("content-type")?.split(";", 1)[0].trim().toLowerCase();
  const contentLength = Number(request.headers.get("content-length") ?? "0");
  if (contentType !== "application/x-www-form-urlencoded" || contentLength > 16_384) return null;
  try {
    return await request.formData();
  } catch {
    return null;
  }
}

function stringField(form: FormData, name: string, maxLength: number): string | null {
  const value = form.get(name);
  return typeof value === "string" && value.length <= maxLength ? value : null;
}

async function callAuth(
  auth: Auth,
  url: URL,
  endpoint: string,
  body: Record<string, unknown>,
  request: Request,
): Promise<Response> {
  const headers = new Headers({
    accept: "application/json",
    "content-type": "application/json",
    origin: url.origin,
    referer: new URL("/", url.origin).href,
  });
  const cookie = request.headers.get("cookie");
  if (cookie) headers.set("cookie", cookie);
  return auth.handler(new Request(new URL(`/api/auth/${endpoint}`, url.origin), {
    method: "POST",
    headers,
    body: JSON.stringify(body),
  }));
}

async function hasSession(auth: Auth, request: Request, url: URL): Promise<boolean> {
  const headers = new Headers({ accept: "application/json" });
  const cookie = request.headers.get("cookie");
  if (!cookie) return false;
  headers.set("cookie", cookie);
  const response = await auth.handler(new Request(new URL("/api/auth/get-session", url.origin), { headers }));
  if (!response.ok) return false;
  const result: unknown = await response.json();
  return Boolean(
    result && typeof result === "object" &&
    "session" in result && result.session &&
    "user" in result && result.user,
  );
}

function signInLocation(origin: string, oauthQuery: string): string {
  const location = new URL("/sign-in", origin);
  location.search = `?${oauthQuery}`;
  return location.href;
}

function consentLocation(origin: string, oauthQuery: string): string {
  const location = new URL("/consent", origin);
  location.search = `?${oauthQuery}`;
  return location.href;
}

export async function handleSignIn(request: Request, auth: Auth): Promise<Response> {
  const url = currentUrl(request);
  if (request.method === "GET") {
    const oauthQuery = signedQueryFromUrl(url);
    return oauthQuery
      ? pageResponse(request, signInHtml(oauthQuery))
      : pageResponse(request, signInHtml("", "This sign-in link is invalid or expired."), 400);
  }
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: { allow: "GET, POST" } });
  }
  if (!isSameOriginPost(request, url.origin)) return pageResponse(request, signInHtml("", "Request origin was rejected."), 403);

  const form = await readForm(request);
  const oauthQuery = form && stringField(form, "oauth_query", MAX_OAUTH_QUERY_LENGTH);
  if (!form || !oauthQuery || !validOAuthQuery(oauthQuery, url.origin)) {
    return pageResponse(request, signInHtml("", "This sign-in link is invalid or expired."), 400);
  }
  const email = stringField(form, "email", 254);
  const password = stringField(form, "password", 128);
  const name = stringField(form, "name", 120);
  const mode = stringField(form, "mode", 16);
  if (!email || !password || (mode !== "signin" && mode !== "signup") || (mode === "signup" && (!name || !name.trim()))) {
    return pageResponse(request, signInHtml(oauthQuery, "Enter valid account details and try again."), 400);
  }

  const endpoint = mode === "signup" ? "sign-up/email" : "sign-in/email";
  const body = mode === "signup" ? { name: (name ?? "").trim(), email, password } : { email, password };
  const response = await callAuth(auth, url, endpoint, body, request);
  if (!response.ok) {
    return pageResponse(request, signInHtml(oauthQuery, "Sign-in failed. Check your details and try again."), response.status === 429 ? 429 : 401);
  }

  const cookies = response.headers.getSetCookie();
  return redirectResponse(consentLocation(url.origin, oauthQuery), cookies);
}

export async function handleConsent(request: Request, auth: Auth): Promise<Response> {
  const url = currentUrl(request);
  if (request.method === "GET") {
    const oauthQuery = signedQueryFromUrl(url);
    if (!oauthQuery) return consentPageResponse(request, consentHtml("", "This consent link is invalid or expired."), 400);
    if (!await hasSession(auth, request, url)) return redirectResponse(signInLocation(url.origin, oauthQuery));
    return consentPageResponse(request, consentHtml(oauthQuery));
  }
  if (request.method !== "POST") {
    return new Response("Method not allowed", { status: 405, headers: { allow: "GET, POST" } });
  }
  if (!isSameOriginPost(request, url.origin)) return consentPageResponse(request, consentHtml("", "Request origin was rejected."), 403);

  const form = await readForm(request);
  const oauthQuery = form && stringField(form, "oauth_query", MAX_OAUTH_QUERY_LENGTH);
  const decision = form && stringField(form, "decision", 16);
  if (!form || !oauthQuery || !validOAuthQuery(oauthQuery, url.origin) || (decision !== "approve" && decision !== "deny")) {
    return consentPageResponse(request, consentHtml("", "This consent request is invalid or expired."), 400);
  }
  if (!await hasSession(auth, request, url)) return redirectResponse(signInLocation(url.origin, oauthQuery));

  const response = await callAuth(auth, url, "oauth2/consent", {
    accept: decision === "approve",
    oauth_query: oauthQuery,
  }, request);
  if (!response.ok) return consentPageResponse(request, consentHtml(oauthQuery, "Consent could not be processed. Restart the connection and try again."), response.status === 401 ? 401 : 400);

  const result: unknown = await response.json();
  if (!result || typeof result !== "object" || !("redirect" in result) || result.redirect !== true || !("url" in result) || typeof result.url !== "string") {
    return consentPageResponse(request, consentHtml(oauthQuery, "The authorization server returned an invalid response."), 502);
  }
  return redirectResponse(result.url, response.headers.getSetCookie());
}
