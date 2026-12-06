export interface Caller {
  userId: string;
  orgId: string;
  role: string;
}

export interface AccessTokenClaims {
  sub?: unknown;
  org_id?: unknown;
}

export async function resolveCaller(
  env: Env,
  claims: AccessTokenClaims,
): Promise<Caller | null> {
  if (typeof claims.sub !== "string" || typeof claims.org_id !== "string") {
    return null;
  }

  const membership = await env.DB.prepare(
    "SELECT role FROM member WHERE user_id = ?1 AND organization_id = ?2 LIMIT 1",
  )
    .bind(claims.sub, claims.org_id)
    .first<{ role: string }>();
  return membership
    ? { userId: claims.sub, orgId: claims.org_id, role: membership.role }
    : null;
}
