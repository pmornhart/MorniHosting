/**
 * Why another service (NetBird, GitHub …) could not be reached, from the low-level error under fetch's
 * "fetch failed" – shown to the admin (errors.<service>_unreachable_<reason>), so "not reachable" says whether it
 * is the name, a hang or a refusal.
 */
export type Unreachable = 'dns' | 'timeout' | 'refused' | 'tls' | 'route';
const REASONS: Readonly<Record<string, Unreachable>> = {
  ENOTFOUND: 'dns',
  EAI_AGAIN: 'dns',
  TimeoutError: 'timeout',
  AbortError: 'timeout',
  ETIMEDOUT: 'timeout',
  UND_ERR_CONNECT_TIMEOUT: 'timeout',
  ECONNREFUSED: 'refused',
  ECONNRESET: 'refused',
  UND_ERR_SOCKET: 'refused',
  ENETUNREACH: 'route',
  EHOSTUNREACH: 'route',
  CERT_HAS_EXPIRED: 'tls',
  ERR_TLS_CERT_ALTNAME_INVALID: 'tls',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'tls',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'tls',
  SELF_SIGNED_CERT_IN_CHAIN: 'tls',
};
/** Reasons that are often over a second later (a hang, a reset): one more try before giving up. */
const RETRY: readonly (Unreachable | null)[] = ['timeout', 'refused'];
const MAX_CAUSE_DEPTH = 5;

/** The error chain (fetch wraps the real reason in "cause"), as names and codes to look up. */
function errorNames(err: unknown, depth = 0): string[] {
  if (!(err instanceof Error) || depth > MAX_CAUSE_DEPTH) return [];
  const code = (err as { code?: unknown }).code;
  return [err.name, ...(typeof code === 'string' ? [code] : []), ...errorNames(err.cause, depth + 1)];
}

export function unreachableReason(err: unknown): Unreachable | null {
  return (
    errorNames(err)
      .map((name) => REASONS[name])
      .find((reason): reason is Unreachable => reason !== undefined) ?? null
  );
}

/** A hang or a reset is often gone a moment later: reading again is worth one more try. */
export function worthRetrying(reason: Unreachable | null): boolean {
  return RETRY.includes(reason);
}
