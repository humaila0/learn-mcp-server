import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchClientMetadataResource } from "../src/oauth-network";

afterEach(() => vi.unstubAllGlobals());

describe("CIMD network policy", () => {
  it("rejects hosts outside the exact trusted endpoint allowlist before fetching", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      fetchClientMetadataResource("https://attacker.example/oauth/client.json"),
    ).rejects.toThrow("approved Claude or ChatGPT endpoint");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("rejects nonstandard ports even on an allowed hostname", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      fetchClientMetadataResource("https://chatgpt.com:8443/oauth/client.json"),
    ).rejects.toThrow("approved Claude or ChatGPT endpoint");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("keeps redirects blocked for an approved metadata host", async () => {
    const fetchMock = vi.fn(async () =>
      new Response(null, { status: 302, headers: { location: "https://attacker.example/" } }),
    );
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      fetchClientMetadataResource("https://chatgpt.com/oauth/client.json"),
    ).rejects.toThrow("must not redirect");
    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({ redirect: "manual" }),
    );
  });

  it("allows Claude's exact CIMD document URL", async () => {
    const metadata = new Response(JSON.stringify({ client_id: "https://claude.ai/oauth/mcp-oauth-client-metadata" }), {
      headers: { "content-type": "application/json" },
    });
    const fetchMock = vi.fn(async () => metadata);
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      fetchClientMetadataResource("https://claude.ai/oauth/mcp-oauth-client-metadata"),
    ).resolves.toBe(metadata);
    expect(fetchMock).toHaveBeenCalledWith(
      expect.any(URL),
      expect.objectContaining({ redirect: "manual" }),
    );
  });

  it("rejects other paths on the Claude hostname", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    await expect(
      fetchClientMetadataResource("https://claude.ai/oauth/other-client.json"),
    ).rejects.toThrow("approved Claude or ChatGPT endpoint");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("passes through 304 revalidation responses", async () => {
    const notModified = new Response(null, { status: 304 });
    vi.stubGlobal("fetch", vi.fn(async () => notModified));
    await expect(
      fetchClientMetadataResource("https://chatgpt.com/oauth/client.json"),
    ).resolves.toBe(notModified);
  });
});
