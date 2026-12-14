// @ts-nocheck — matches the surrounding services; typed modules are opt-in.
/**
 * services/ssrfGuard.ts
 * ─────────────────────
 * Decide whether the server may open a connection to a host a user supplied
 * (synthetic checks: URLs and host:port). Same rules as database connections
 * (routes/platform/connectionRoutes.ts):
 *
 *   • Cloud metadata endpoints (169.254.0.0/16, fd00:ec2::254,
 *     metadata.google.internal) are refused always: they hand out the
 *     server's own cloud credentials.
 *   • Private and local addresses (10/8, 172.16/12, 192.168/16, 127/8,
 *     100.64/10, ::1, fc00::/7, fe80::/10, localhost, *.local) are refused on
 *     the cloud deployment, and allowed on self-hosted installs, where watching
 *     your own network is the point. PULSEDB_ALLOW_PRIVATE_NETWORKS=true|false
 *     overrides.
 *
 * Both the literal host and every address it resolves to are checked, so a
 * public name pointing at an internal address does not slip through. Callers
 * check again right before connecting (the name can resolve differently later).
 */
import dns from 'node:dns/promises';
import net from 'node:net';

export function privateNetworksAllowed(env = process.env) {
    return env.PULSEDB_ALLOW_PRIVATE_NETWORKS ? env.PULSEDB_ALLOW_PRIVATE_NETWORKS === 'true' : env.VERCEL !== '1';
}

/** IPv4 dotted quad, also when written as IPv4-mapped IPv6 (::ffff:10.0.0.1). */
function v4Octets(ip) {
    const m = String(ip).match(/(?:^|:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    return m ? m.slice(1).map(Number) : null;
}

export function isMetadataAddress(hostOrIp) {
    const s = String(hostOrIp || '').toLowerCase().replace(/^\[|\]$/g, '');
    const o = v4Octets(s);
    if (o && o[0] === 169 && o[1] === 254) return true;
    return s === 'fd00:ec2::254' || s === 'metadata.google.internal' || s === 'metadata';
}

export function isPrivateAddress(hostOrIp) {
    const s = String(hostOrIp || '').toLowerCase().replace(/^\[|\]$/g, '');
    if (!s) return false;
    if (s === 'localhost' || s.endsWith('.localhost') || s.endsWith('.local')) return true;
    const o = v4Octets(s);
    if (o) {
        return (
            o[0] === 0 ||
            o[0] === 10 ||
            o[0] === 127 ||
            (o[0] === 169 && o[1] === 254) ||
            (o[0] === 172 && o[1] >= 16 && o[1] <= 31) ||
            (o[0] === 192 && o[1] === 168) ||
            (o[0] === 100 && o[1] >= 64 && o[1] <= 127)
        );
    }
    if (net.isIPv6(s)) return s === '::1' || s === '::' || /^f[cd]/.test(s) || /^fe[89ab]/.test(s);
    return false;
}

/**
 * Throws (status 400) unless the server may connect to `host` under the rules
 * above. Resolution failures are left to the connection attempt itself.
 */
export async function assertAllowedHost(host, { allowPrivate = privateNetworksAllowed() } = {}) {
    const h = String(host || '').trim().replace(/^\[|\]$/g, '');
    const refuse = (why) => {
        throw Object.assign(new Error(why), { status: 400 });
    };
    if (!h) refuse('A host is required.');
    const metadata = 'Cloud metadata addresses are not allowed.';
    const privateNet = 'Private and local addresses are not allowed on this PulseDB server.';
    if (isMetadataAddress(h)) refuse(metadata);
    if (!allowPrivate && isPrivateAddress(h)) refuse(privateNet);
    if (net.isIP(h)) return;
    let records = [];
    try {
        records = await dns.lookup(h, { all: true });
    } catch {
        return;
    }
    if (records.some((r) => isMetadataAddress(r.address))) refuse(metadata);
    if (!allowPrivate && records.some((r) => isPrivateAddress(r.address))) refuse(privateNet);
}

/** A synthetic-check target: { kind: 'http', url } or { kind: 'tcp', host, port }. Throws status 400. */
export function parseCheckTarget(kind, target) {
    const bad = (why) => {
        throw Object.assign(new Error(why), { status: 400 });
    };
    if ((kind || 'http') === 'http') {
        let u;
        try {
            u = new URL(String(target));
        } catch {
            bad('target must be a full http:// or https:// URL.');
        }
        if (u.protocol !== 'http:' && u.protocol !== 'https:') bad('target must be an http:// or https:// URL.');
        if (u.username || u.password) bad('Put credentials in headers, not in the URL.');
        return { kind: 'http', url: u.toString(), host: u.hostname };
    }
    if (kind === 'tcp') {
        const m = /^\s*(\[[^\]]+\]|[^:\s]+):(\d{1,5})\s*$/.exec(String(target));
        const port = m ? Number(m[2]) : 0;
        if (!m || port < 1 || port > 65535) bad('A tcp target looks like host:port.');
        return { kind: 'tcp', host: m[1].replace(/^\[|\]$/g, ''), port };
    }
    return bad('kind must be http or tcp.');
}
