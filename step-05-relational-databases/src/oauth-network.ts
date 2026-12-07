/**
 * Network transport for Client ID Metadata Documents (CIMD).
 *
 * A CIMD client identifies itself with an HTTPS URL. The auth server must fetch
 * that URL, so a hostile client could otherwise make us request internal hosts
 * (an SSRF attack). The CIMD plugin requires a transport that resolves a host
 * once, rejects special-use addresses, pins the approved address and refuses
 * redirects. This server accepts CIMD and client JWKS only from the exact
 * Claude and ChatGPT endpoints needed by the supported clients. Cloudflare
 * Workers' standard fetch does not guarantee DNS pinning, so even this
 * allowlist cannot fully prevent DNS rebinding.
 */

/** Largest metadata document we will accept, when the server states a length. */
const MAX_METADATA_BYTES = 64 * 1024;

/** Metadata documents are small; a slow host must not hold a request open. */
const FETCH_TIMEOUT_MS = 5_000;

const TRUSTED_ENDPOINTS = new Set([
  "chatgpt.com/oauth/client.json",
  "chatgpt.com/oauth/jwks.json",
  "claude.ai/oauth/mcp-oauth-client-metadata",
]);

/**
 * The transport the CIMD plugin calls. It receives the URL from a client, so
 * every check here is a security boundary, not a convenience.
 */
export async function fetchClientMetadataResource(
  input: RequestInfo | URL,
  init?: RequestInit,
): Promise<Response> {
  const request = new Request(input, init);
  const url = new URL(request.url);

  if (url.protocol !== "https:") {
    throw new Error("CIMD client metadata must be served over HTTPS");
  }
  if (url.username || url.password) {
    throw new Error("CIMD client metadata URL must not contain credentials");
  }
  if (
    url.port !== "" ||
    !TRUSTED_ENDPOINTS.has(`${url.hostname.toLowerCase()}${url.pathname}`)
  ) {
    throw new Error("CIMD metadata and JWKS URLs must use an approved Claude or ChatGPT endpoint");
  }
  if (url.search || url.hash) {
    throw new Error("CIMD metadata and JWKS URLs must not contain a query or fragment");
  }

  const response = await fetch(url, {
    method: "GET",
    headers: { accept: "application/json, application/jwk-set+json" },
    // A redirect could point at an internal host after the checks above.
    redirect: "manual",
    signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
  });

  if (response.status === 304) return response;
  if (response.status >= 300 && response.status < 400) {
    throw new Error("CIMD client metadata must not redirect");
  }
  if (!response.ok) {
    throw new Error(`CIMD client metadata returned HTTP ${response.status}`);
  }

  const declaredLength = Number(response.headers.get("content-length") ?? "0");
  if (declaredLength > MAX_METADATA_BYTES) {
    throw new Error("CIMD client metadata document is too large");
  }

  return response;
}
