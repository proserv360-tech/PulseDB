// @ts-nocheck — matches the surrounding core modules; typed modules are opt-in.

/**
 * The value for Express's 'trust proxy' setting, which decides where req.ip
 * comes from. The login rate limiter, the IP allow-list and the session and
 * audit records all key on req.ip.
 *
 * - TRUST_PROXY set: use it. "true" / "false", a hop count such as "1", or a
 *   comma-separated list of addresses, CIDRs or the keywords loopback,
 *   linklocal and uniquelocal (passed to Express as a list).
 * - Otherwise on Vercel: 1. Vercel's edge is the single proxy in front of the
 *   function and sets X-Forwarded-For to the client's address.
 * - Otherwise: false. req.ip is the socket address and X-Forwarded-For is
 *   ignored, so a client cannot pick its own req.ip.
 *
 * Without this, req.ip behind a proxy was the proxy's address, so every user
 * shared one login-failure bucket and the IP allow-list saw only the proxy.
 */
export function resolveTrustProxy(env = process.env) {
    const raw = typeof env.TRUST_PROXY === 'string' ? env.TRUST_PROXY.trim() : '';
    if (raw !== '') return parseTrustProxy(raw);
    return env.VERCEL === '1' ? 1 : false;
}

/** Turn a TRUST_PROXY string into a value Express accepts for 'trust proxy'. */
export function parseTrustProxy(raw) {
    const value = String(raw).trim();
    const lower = value.toLowerCase();
    if (lower === '' || lower === 'false') return false;
    if (lower === 'true') return true;
    if (/^\d+$/.test(value)) return Number(value);
    // Express checks each entry when the setting is applied and throws on a
    // bad address, so a typo stops the server at startup instead of silently
    // trusting the wrong hops.
    return value.split(',').map((s) => s.trim()).filter(Boolean);
}
