// @ts-nocheck — matches the surrounding services; typed modules are opt-in.
/**
 * services/ssrfGuard.ts
 * ─────────────────────
 * Decide whether the server may open a connection to a host a user supplied:
 * synthetic checks (URLs and host:port), database connections
 * (routes/platform/connectionRoutes.ts, and again at every dial in
 * core/connectionPools.ts) and the PulseDB Agent's routing (agentRelay.ts).
 *
 *   • Cloud metadata endpoints (169.254.0.0/16, fd00:ec2::254,
 *     100.100.100.200, metadata.google.internal) are refused always: they
 *     hand out the server's own cloud credentials.
 *   • Private and local addresses (10/8, 172.16/12, 192.168/16, 127/8, 0/8,
 *     100.64/10, ::1, ::, fc00::/7, fe80::/10, localhost, *.local) are refused
 *     on the cloud deployment, and allowed on self-hosted installs, where
 *     watching your own network is the point. PULSEDB_ALLOW_PRIVATE_NETWORKS=
 *     true|false overrides.
 *
 * An IP literal is judged by the address it reaches, not by how it is written:
 * an IPv6 spelling that carries an IPv4 address (::ffff:7f00:1,
 * ::ffff:169.254.169.254, ::10.0.0.5, 64:ff9b::a00:5, 2002:a00:5::) counts as
 * that IPv4 address, and 0:0:0:0:0:0:0:1 is ::1. Matching on the text let
 * those spellings through, including to the metadata address.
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

/**
 * An IP literal as the address it reaches: { v: 4, o: [four octets] } or
 * { v: 6, g: [eight 16-bit groups] }. IPv6 forms that carry an IPv4 address
 * come back as that IPv4 address. Brackets and a zone (%eth0) are ignored.
 * null when `value` is not an IP literal (a name, or nothing).
 */
export function parseIp(value) {
    let s = String(value ?? '')
        .trim()
        .toLowerCase();
    if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
    s = s.replace(/%.*$/, '');
    if (net.isIPv4(s)) return { v: 4, o: s.split('.').map(Number) };
    if (!net.isIPv6(s)) return null;
    const g = v6Groups(s);
    const v4 = embeddedV4(g);
    return v4 ? { v: 4, o: v4 } : { v: 6, g };
}

/** The eight groups of a valid IPv6 literal (net.isIPv6 has checked it). */
function v6Groups(s) {
    // A dotted IPv4 tail (::ffff:10.0.0.1) is the last two groups.
    const tail = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(s);
    if (tail) {
        const [a, b, c, d] = tail.slice(1).map(Number);
        s = `${s.slice(0, tail.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
    }
    const [head, rest] = s.includes('::') ? s.split('::') : [s, null];
    const left = head ? head.split(':') : [];
    const right = rest ? rest.split(':') : [];
    const fill = rest === null ? [] : new Array(8 - left.length - right.length).fill('0');
    return [...left, ...fill, ...right].map((x) => parseInt(x, 16));
}

/** The IPv4 address an IPv6 address hands its traffic to, when it embeds one. */
function embeddedV4(g) {
    const v4 = (hi, lo) => [hi >> 8, hi & 255, lo >> 8, lo & 255];
    const zero = (from, to) => g.slice(from, to).every((x) => x === 0);
    // ::ffff:a.b.c.d (IPv4-mapped) and ::a.b.c.d (IPv4-compatible; this also
    // makes :: 0.0.0.0 and ::1 0.0.0.1, both local).
    if (zero(0, 5) && (g[5] === 0xffff || g[5] === 0)) return v4(g[6], g[7]);
    // ::ffff:0:a.b.c.d (IPv4-translated)
    if (zero(0, 4) && g[4] === 0xffff && g[5] === 0) return v4(g[6], g[7]);
    // 64:ff9b::a.b.c.d (NAT64)
    if (g[0] === 0x64 && g[1] === 0xff9b && zero(2, 6)) return v4(g[6], g[7]);
    // 2002:aabb:ccdd:: (6to4)
    if (g[0] === 0x2002) return v4(g[1], g[2]);
    return null;
}

function privateIp(ip) {
    if (ip.v === 4) {
        const [a, b] = ip.o;
        return (
            a === 0 ||
            a === 10 ||
            a === 127 ||
            (a === 169 && b === 254) ||
            (a === 172 && b >= 16 && b <= 31) ||
            (a === 192 && b === 168) ||
            (a === 100 && b >= 64 && b <= 127) ||
            a >= 224 // multicast, reserved, broadcast
        );
    }
    const [g0, g1, g2] = ip.g;
    return (
        (g0 & 0xfe00) === 0xfc00 || // fc00::/7 unique local
        (g0 & 0xffc0) === 0xfe80 || // fe80::/10 link-local
        (g0 & 0xffc0) === 0xfec0 || // fec0::/10 site-local (deprecated)
        (g0 & 0xff00) === 0xff00 || // multicast
        (g0 === 0x64 && g1 === 0xff9b && g2 === 1) // 64:ff9b:1::/48 local-use NAT64
    );
}

function metadataIp(ip) {
    if (ip.v === 4) return (ip.o[0] === 169 && ip.o[1] === 254) || ip.o.join('.') === '100.100.100.200';
    return ip.g.map((x) => x.toString(16)).join(':') === 'fd00:ec2:0:0:0:0:0:254';
}

/** A host name as compared here: lower case, no brackets, no trailing dot. */
const hostName = (value) =>
    String(value ?? '')
        .trim()
        .toLowerCase()
        .replace(/^\[|\]$/g, '')
        .replace(/\.$/, '');

export function isMetadataAddress(hostOrIp) {
    const ip = parseIp(hostOrIp);
    if (ip) return metadataIp(ip);
    const s = hostName(hostOrIp);
    return s === 'metadata.google.internal' || s === 'metadata';
}

export function isPrivateAddress(hostOrIp) {
    const ip = parseIp(hostOrIp);
    if (ip) return privateIp(ip);
    const s = hostName(hostOrIp);
    return s === 'localhost' || s.endsWith('.localhost') || s.endsWith('.local');
}

/**
 * Why the server may not connect to `host` under the rules above: 'metadata',
 * 'private', or null when it may. Resolution failures are left to the
 * connection attempt itself.
 */
export async function hostRefusal(host, { allowPrivate = privateNetworksAllowed() } = {}) {
    const h = String(host || '')
        .trim()
        .replace(/^\[|\]$/g, '');
    if (isMetadataAddress(h)) return 'metadata';
    if (!allowPrivate && isPrivateAddress(h)) return 'private';
    if (!h || parseIp(h)) return null;
    let records = [];
    try {
        records = await dns.lookup(h, { all: true });
    } catch {
        return null;
    }
    if (records.some((r) => isMetadataAddress(r.address))) return 'metadata';
    if (!allowPrivate && records.some((r) => isPrivateAddress(r.address))) return 'private';
    return null;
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
    const refusal = await hostRefusal(h, { allowPrivate });
    if (refusal === 'metadata') refuse('Cloud metadata addresses are not allowed.');
    if (refusal === 'private') refuse('Private and local addresses are not allowed on this PulseDB server.');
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
