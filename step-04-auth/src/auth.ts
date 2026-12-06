import { drizzle } from "drizzle-orm/d1";
import { drizzleAdapter } from "@better-auth/drizzle-adapter";
import { cimd } from "@better-auth/cimd";
import { mcp } from "@better-auth/mcp";
import { betterAuth } from "better-auth";
import { jwt, organization } from "better-auth/plugins";
import * as authSchema from "./db/auth-schema";
import { fetchClientMetadataResource } from "./oauth-network";

const schema = {
  user: authSchema.user,
  session: authSchema.session,
  account: authSchema.account,
  verification: authSchema.verification,
  jwks: authSchema.jwks,
  oauthClient: authSchema.oauthClient,
  oauthResource: authSchema.oauthResource,
  oauthClientResource: authSchema.oauthClientResource,
  oauthRefreshToken: authSchema.oauthRefreshToken,
  oauthAccessToken: authSchema.oauthAccessToken,
  oauthConsent: authSchema.oauthConsent,
  oauthClientAssertion: authSchema.oauthClientAssertion,
  organization: authSchema.organization,
  member: authSchema.member,
  invitation: authSchema.invitation,
};

export function createAuth(env: Env, request: Request) {
  const origin = new URL(request.url).origin;
  const db = drizzle(env.DB, { schema });
  const adapter = drizzleAdapter(db, { provider: "sqlite", schema });

  return betterAuth({
    appName: "learn-mcp-step-04",
    baseURL: `${origin}/api/auth`,
    secret: env.BETTER_AUTH_SECRET,
    database: adapter,
    emailAndPassword: { enabled: true },
    plugins: [
      jwt({ disableSettingJwtHeader: true }),
      mcp({
        resource: `${origin}/mcp`,
        scopes: ["openid", "profile", "email", "offline_access", "mcp:access"],
        loginPage: "/sign-in",
        consentPage: "/consent",
        allowDynamicClientRegistration: true,
        allowUnauthenticatedClientRegistration: true,
        postLogin: {
          page: "/consent",
          shouldRedirect: () => false,
          consentReferenceId: ({ session }) =>
            typeof session.activeOrganizationId === "string"
              ? session.activeOrganizationId
              : undefined,
        },
        customAccessTokenClaims: ({ referenceId }) => ({ org_id: referenceId }),
      }),
      cimd({
        fetchClientMetadataResource,
        metadataProfile: "mcp-2026-07-28",
      }),
      organization({ creatorRole: "admin" }),
    ],
    databaseHooks: {
      session: {
        create: {
          before: async (session, context) => {
            if (!context) throw new Error("Auth context is required to create a company");
            const existing = await context.context.adapter.findOne<{ organizationId: string }>({
              model: "member",
              where: [{ field: "userId", value: session.userId }],
              select: ["organizationId"],
            });
            if (existing) {
              return { data: { ...session, activeOrganizationId: existing.organizationId } };
            }

            const now = new Date();
            const organizationId = crypto.randomUUID();
            await context.context.adapter.create({
              model: "organization",
              forceAllowId: true,
              data: {
                id: organizationId,
                name: "My company",
                slug: `company-${crypto.randomUUID()}`,
                createdAt: now,
              },
            });
            await context.context.adapter.create({
              model: "member",
              forceAllowId: true,
              data: {
                id: crypto.randomUUID(),
                organizationId,
                userId: session.userId,
                role: "admin",
                createdAt: now,
              },
            });
            return { data: { ...session, activeOrganizationId: organizationId } };
          },
        },
      },
    },
  });
}
