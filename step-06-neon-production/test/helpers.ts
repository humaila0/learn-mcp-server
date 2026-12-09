import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { env, exports } from "cloudflare:workers";
import migrationSql from "../migrations/0000_better_auth_schema.sql?raw";

export const MCP_URL = new URL("https://step-06.test/mcp");
const ORIGIN = MCP_URL.origin;

let migrationReady: Promise<void> | undefined;

async function ensureSchema(): Promise<void> {
  migrationReady ??= (async () => {
    for (const statement of migrationSql.split(/--> statement-breakpoint/g).map((part) => part.trim()).filter(Boolean)) {
      await env.DB.prepare(statement).run();
    }
  })();
  await migrationReady;
}

export async function workerFetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response> {
  await ensureSchema();
  return exports.default.fetch(input, init);
}

async function request(path: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers);
  if (init?.method && init.method !== "GET" && !headers.has("origin")) {
    headers.set("origin", ORIGIN);
  }
  return workerFetch(new URL(path, ORIGIN), { ...init, headers });
}

async function json(response: Response): Promise<Record<string, unknown>> {
  const body: unknown = await response.json();
  if (!response.ok) throw new Error(`Test auth request failed (${response.status}): ${JSON.stringify(body)}`);
  if (!body || typeof body !== "object") throw new Error("Expected JSON object from auth endpoint");
  return body as Record<string, unknown>;
}

function base64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export interface TestIdentity {
  accessToken: string;
  userId: string;
  orgId: string;
}

export interface BrowserOAuthSetup {
  email: string;
  password: string;
  oauthQuery: string;
  clientId: string;
  redirectUri: string;
  state: string;
  verifier: string;
}

export async function createBrowserOAuthSetup(createAccount = true): Promise<BrowserOAuthSetup> {
  const suffix = crypto.randomUUID();
  const email = `browser-${suffix}@example.test`;
  const password = "browser-test-password-12345";
  const redirectUri = "https://claude.ai/api/mcp/auth_callback";
  if (createAccount) {
    await json(await request("/api/auth/sign-up/email", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name: "Browser Flow Test", email, password }),
    }));
  }

  const registration = await json(await request("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Browser flow test client",
      redirect_uris: [redirectUri],
      token_endpoint_auth_method: "none",
      scope: "openid profile email offline_access mcp:access",
    }),
  }));
  const clientId = registration.client_id;
  if (typeof clientId !== "string") throw new Error("OAuth registration did not return client_id");

  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const state = crypto.randomUUID();
  const authorize = new URL("/api/auth/oauth2/authorize", ORIGIN);
  authorize.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: redirectUri,
    response_type: "code",
    scope: "openid profile email mcp:access",
    resource: MCP_URL.href,
    code_challenge: challenge,
    code_challenge_method: "S256",
    state,
  }).toString();
  const authorization = await json(await request(`${authorize.pathname}${authorize.search}`, {
    headers: { accept: "application/json" },
  }));
  if (authorization.redirect !== true || typeof authorization.url !== "string") {
    throw new Error("Unauthenticated authorization did not return a sign-in URL");
  }
  const oauthUrl = new URL(authorization.url, ORIGIN);
  if (oauthUrl.pathname !== "/sign-in" || !oauthUrl.search) {
    throw new Error("Authorization did not preserve the sign-in continuation");
  }
  return { email, password, oauthQuery: oauthUrl.search.slice(1), clientId, redirectUri, state, verifier };
}

export async function createTestIdentity(scope = "openid profile email mcp:access"): Promise<TestIdentity> {
  const suffix = crypto.randomUUID();
  const signUpResponse = await request("/api/auth/sign-up/email", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      name: `Test ${suffix.slice(0, 8)}`,
      email: `test-${suffix}@example.test`,
      password: "test-password-12345",
    }),
  });
  const signup = await json(signUpResponse);
  const user = signup.user as { id?: unknown } | undefined;
  if (typeof user?.id !== "string") throw new Error("Sign-up did not return a user id");
  const cookie = signUpResponse.headers.get("set-cookie")?.split(";")[0];
  if (!cookie) throw new Error("Sign-up did not set a session cookie");

  const registration = await json(await request("/api/auth/oauth2/register", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      client_name: "Step 06 test client",
      redirect_uris: ["https://client.test/callback"],
      token_endpoint_auth_method: "none",
      scope: "openid profile email offline_access mcp:access",
    }),
  }));
  const clientId = registration.client_id;
  if (typeof clientId !== "string") throw new Error("OAuth registration did not return client_id");

  const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
  const authorize = new URL("/api/auth/oauth2/authorize", ORIGIN);
  authorize.search = new URLSearchParams({
    client_id: clientId,
    redirect_uri: "https://client.test/callback",
    response_type: "code",
    scope,
    resource: MCP_URL.href,
    code_challenge: challenge,
    code_challenge_method: "S256",
  }).toString();
  const authorizeResponse = await request(`${authorize.pathname}${authorize.search}`, {
    headers: { accept: "application/json", cookie },
  });
  const authorization = await json(authorizeResponse);
  if (authorization.redirect !== true || typeof authorization.url !== "string") {
    throw new Error("Authorization did not return the next OAuth URL");
  }

  const oauthQuery = new URL(authorization.url, ORIGIN).search.slice(1);
  const consent = await json(await request("/api/auth/oauth2/consent", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json", cookie },
    body: JSON.stringify({ accept: true, oauth_query: oauthQuery }),
  }));
  if (consent.redirect !== true || typeof consent.url !== "string") {
    throw new Error("Consent did not return the OAuth callback URL");
  }
  const code = new URL(consent.url).searchParams.get("code");
  if (!code) throw new Error("Consent callback did not contain an authorization code");

  const tokenResponse = await json(await request("/api/auth/oauth2/token", {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: "https://client.test/callback",
      code_verifier: verifier,
      resource: MCP_URL.href,
    }),
  }));
  if (typeof tokenResponse.access_token !== "string") throw new Error("Token response has no access_token");
  const claimsPart = tokenResponse.access_token.split(".")[1];
  const claims = JSON.parse(atob(claimsPart.replace(/-/g, "+").replace(/_/g, "/"))) as Record<string, unknown>;
  if (typeof claims.org_id !== "string") throw new Error("Access token has no organization claim");

  return { accessToken: tokenResponse.access_token, userId: user.id, orgId: claims.org_id };
}

export async function connectClient(name = "step-06-test-client"): Promise<Client> {
  const identity = await createTestIdentity();
  return connectAs(identity, name);
}

export async function connectAs(identity: TestIdentity, name = "step-06-test-client"): Promise<Client> {
  const client = new Client({ name, version: "0.1.0" });
  const authenticatedFetch: typeof fetch = (input, init) => {
    const headers = new Headers(input instanceof Request ? input.headers : undefined);
    new Headers(init?.headers).forEach((value, key) => headers.set(key, value));
    headers.set("authorization", `Bearer ${identity.accessToken}`);
    return workerFetch(input, { ...init, headers });
  };
  await client.connect(new StreamableHTTPClientTransport(MCP_URL, { fetch: authenticatedFetch }));
  return client;
}
