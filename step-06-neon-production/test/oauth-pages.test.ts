import { describe, expect, it } from "vitest";
import { createBrowserOAuthSetup, MCP_URL, workerFetch } from "./helpers";
import { isSameOriginPost } from "../src/oauth-pages";

const ORIGIN = MCP_URL.origin;

describe("OAuth form origin validation", () => {
  it("accepts an exact Origin with same-origin fetch metadata", () => {
    const request = new Request(`${ORIGIN}/sign-in`, {
      method: "POST",
      headers: { origin: ORIGIN, "sec-fetch-site": "same-origin", "sec-fetch-mode": "navigate" },
    });
    expect(isSameOriginPost(request, ORIGIN)).toBe(true);
  });

  it("rejects a mismatched Origin", () => {
    const request = new Request(`${ORIGIN}/sign-in`, {
      method: "POST",
      headers: { origin: "https://attacker.example", "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" },
    });
    expect(isSameOriginPost(request, ORIGIN)).toBe(false);
  });

  it("rejects cross-site fetch metadata even when Origin matches", () => {
    const request = new Request(`${ORIGIN}/sign-in`, {
      method: "POST",
      headers: { origin: ORIGIN, "sec-fetch-site": "cross-site", "sec-fetch-mode": "navigate" },
    });
    expect(isSameOriginPost(request, ORIGIN)).toBe(false);
  });

  it("accepts opaque Origin for same-origin top-level navigation in production", () => {
    const request = new Request("https://learn-mcp-step-06.example/sign-in", {
      method: "POST",
      headers: {
        origin: "null",
        "sec-fetch-site": "same-origin",
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
      },
    });
    expect(isSameOriginPost(request, "https://learn-mcp-step-06.example")).toBe(true);
  });

  it("rejects opaque Origin without same-origin navigation metadata", () => {
    const request = new Request("http://localhost:8787/sign-in", {
      method: "POST",
      headers: {
        origin: "null",
        "sec-fetch-site": "cross-site",
        "sec-fetch-mode": "navigate",
        "sec-fetch-dest": "document",
      },
    });
    expect(isSameOriginPost(request, "http://localhost:8787")).toBe(false);
  });

  it("rejects opaque Origin for a non-navigation request", () => {
    const request = new Request("https://learn-mcp-step-06.example/sign-in", {
      method: "POST",
      headers: {
        origin: "null",
        "sec-fetch-site": "same-origin",
        "sec-fetch-mode": "cors",
        "sec-fetch-dest": "empty",
      },
    });
    expect(isSameOriginPost(request, "https://learn-mcp-step-06.example")).toBe(false);
  });
});

function postForm(path: string, values: Record<string, string>, cookie?: string): Promise<Response> {
  const headers = new Headers({
    origin: ORIGIN,
    "content-type": "application/x-www-form-urlencoded",
  });
  if (cookie) headers.set("cookie", cookie);
  return workerFetch(new URL(path, ORIGIN), {
    method: "POST",
    redirect: "manual",
    headers,
    body: new URLSearchParams(values),
  });
}

function sessionCookie(response: Response): string {
  const value = response.headers.getSetCookie().map((cookie) => cookie.split(";", 1)[0]).join("; ");
  if (!value) throw new Error("Sign-in response did not set a session cookie");
  return value;
}

describe("OAuth browser routes", () => {
  it("signs in, preserves the signed OAuth continuation, obtains consent, and returns a PKCE code", async () => {
    const setup = await createBrowserOAuthSetup();
    const signInPage = await workerFetch(new URL(`/sign-in?${setup.oauthQuery}&display=%3Cscript%3Ealert(1)%3C%2Fscript%3E`, ORIGIN));
    expect(signInPage.status).toBe(200);
    const signInCsp = signInPage.headers.get("content-security-policy");
    expect(signInCsp).toContain("script-src 'none'");
    expect(signInCsp).toContain(`form-action ${ORIGIN};`);
    expect(signInCsp).not.toContain("claude.ai");
    const signInHtml = await signInPage.text();
    expect(signInHtml).toContain("Create account");
    expect(signInHtml).toContain("%3Cscript%3E");
    expect(signInHtml).not.toContain("<script>");

    const signedIn = await postForm("/sign-in", {
      email: setup.email,
      password: setup.password,
      mode: "signin",
      oauth_query: setup.oauthQuery,
    });
    expect(signedIn.status, await signedIn.clone().text()).toBe(303);
    const consentLocation = new URL(signedIn.headers.get("location") ?? "", ORIGIN);
    expect(consentLocation.pathname).toBe("/consent");
    expect(consentLocation.search.slice(1)).toBe(setup.oauthQuery);
    const cookie = sessionCookie(signedIn);

    const consentPage = await workerFetch(consentLocation, { headers: { cookie } });
    expect(consentPage.status).toBe(200);
    expect(consentPage.headers.get("x-frame-options")).toBe("DENY");
    expect(consentPage.headers.get("content-security-policy")).toBe(
      `default-src 'none'; form-action ${ORIGIN} https://claude.ai https://chatgpt.com; base-uri 'none'; frame-ancestors 'none'; object-src 'none'; script-src 'none'; style-src 'none'`,
    );

    const consent = await postForm("/consent", {
      decision: "approve",
      oauth_query: setup.oauthQuery,
    }, cookie);
    expect(consent.status).toBe(303);
    const callback = new URL(consent.headers.get("location") ?? "");
    expect(callback.origin).toBe("https://claude.ai");
    expect(callback.searchParams.get("state")).toBe(setup.state);
    const code = callback.searchParams.get("code");
    expect(code).toBeTruthy();

    const tokenResponse = await workerFetch(new URL("/api/auth/oauth2/token", ORIGIN), {
      method: "POST",
      headers: { origin: ORIGIN, "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: setup.clientId,
        redirect_uri: setup.redirectUri,
        code: code ?? "",
        code_verifier: setup.verifier,
        resource: MCP_URL.href,
      }),
    });
    expect(tokenResponse.status).toBe(200);
    const tokenBody = await tokenResponse.json() as { scope?: string };
    expect(tokenBody.scope?.split(" ")).toContain("mcp:access");
  });

  it("creates a first-time account through the sign-up form before consent", async () => {
    const setup = await createBrowserOAuthSetup(false);
    const signedUp = await postForm("/sign-in", {
      name: "New local user",
      email: setup.email,
      password: setup.password,
      mode: "signup",
      oauth_query: setup.oauthQuery,
    });
    expect(signedUp.status).toBe(303);
    const cookie = sessionCookie(signedUp);

    const consentPage = await workerFetch(
      new URL(signedUp.headers.get("location") ?? "", ORIGIN),
      { headers: { cookie } },
    );
    expect(consentPage.status).toBe(200);

    const consent = await postForm("/consent", {
      decision: "approve",
      oauth_query: setup.oauthQuery,
    }, cookie);
    expect(consent.status).toBe(303);
    const callback = new URL(consent.headers.get("location") ?? "");
    expect(callback.searchParams.get("state")).toBe(setup.state);
    expect(callback.searchParams.get("code")).toBeTruthy();
  });

  it("rejects invalid sign-in and tampered consent, and redirects unauthenticated consent to sign-in", async () => {
    const setup = await createBrowserOAuthSetup();
    const invalidPage = await workerFetch(new URL("/sign-in", ORIGIN));
    expect(invalidPage.status).toBe(400);

    const badLogin = await postForm("/sign-in", {
      email: setup.email,
      password: "wrong-password",
      mode: "signin",
      oauth_query: setup.oauthQuery,
    });
    expect(badLogin.status).toBe(401);
    expect(await badLogin.text()).toContain("Sign-in failed");

    const consentWithoutSession = await postForm("/consent", {
      decision: "approve",
      oauth_query: setup.oauthQuery,
    });
    expect(consentWithoutSession.status, await consentWithoutSession.clone().text()).toBe(303);
    expect(new URL(consentWithoutSession.headers.get("location") ?? "", ORIGIN).pathname).toBe("/sign-in");

    const crossSiteConsent = await workerFetch(new URL("/consent", ORIGIN), {
      method: "POST",
      headers: { origin: "https://attacker.example", "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ decision: "approve", oauth_query: setup.oauthQuery }),
      redirect: "manual",
    });
    expect(crossSiteConsent.status).toBe(403);

    const signedIn = await postForm("/sign-in", {
      email: setup.email,
      password: setup.password,
      mode: "signin",
      oauth_query: setup.oauthQuery,
    });
    const cookie = sessionCookie(signedIn);
    const tampered = new URLSearchParams(setup.oauthQuery);
    tampered.set("sig", "invalid-signature");
    const rejectedConsent = await postForm("/consent", {
      decision: "approve",
      oauth_query: tampered.toString(),
    }, cookie);
    expect(rejectedConsent.status).toBe(400);
    expect(await rejectedConsent.text()).toContain("Consent could not be processed");
  });
});
