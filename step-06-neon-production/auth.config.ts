/**
 * CLI-only Better Auth configuration.
 *
 * `npx auth generate` imports an `auth` export to read the plugin list and
 * produce the database schema. It has no access to a Worker's D1 binding, so
 * this file repeats only what the schema needs: the same plugins and the same
 * table shape. The Worker's real configuration lives in `src/auth.ts`.
 *
 * Regenerate the schema after changing the plugin list here:
 *   npx auth@latest generate --config auth.config.ts \
 *     --adapter drizzle --dialect sqlite --output src/db/auth-schema.ts
 */
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import { fetchClientMetadataResource } from "./src/oauth-network";

export const auth = betterAuth({
  appName: "learn-mcp-step-06",
  baseURL: "https://learn-mcp-step-06.example.workers.dev/api/auth",
  secret: "schema-generation-only-secret-not-used-at-runtime",
  plugins: [
    // JWT signing keys, so MCP access tokens are verifiable JWTs.
    jwt({ disableSettingJwtHeader: true }),
    // The OAuth 2.1 provider plus the MCP protected-resource metadata.
    mcp({
      resource: "https://learn-mcp-step-06.example.workers.dev/mcp",
      scopes: ["openid", "profile", "email", "offline_access", "mcp:access"],
      loginPage: "/sign-in",
      consentPage: "/consent",
      allowDynamicClientRegistration: true,
      allowUnauthenticatedClientRegistration: true,
      postLogin: {
        page: "/consent",
        shouldRedirect: () => false,
        // Consent is stored per company, so the access token can carry it.
        consentReferenceId: ({ session }) =>
          (session.activeOrganizationId as string | undefined) ?? undefined,
      },
      customAccessTokenClaims: ({ referenceId }) => ({ org_id: referenceId }),
    }),
    // Client ID Metadata Documents: the 2026-07-28 preferred registration path.
    cimd({
      fetchClientMetadataResource,
      metadataProfile: "mcp-2026-07-28",
    }),
    // Companies, members and roles: every user belongs to a tenant.
    organization({ creatorRole: "admin" }),
  ],
});
