/** Authorization expiry is optional (user decision 2026-10-17): an absent or
 * null `expires_at` never expires. A present value keeps the strict behavior:
 * an unparseable or already-reached instant is treated as expired. */
export function authorizationExpired(expiresAt: string | null | undefined, nowMs: number): boolean {
  if (expiresAt === undefined || expiresAt === null) return false;
  const at = Date.parse(expiresAt);
  return !Number.isFinite(at) || at <= nowMs;
}
