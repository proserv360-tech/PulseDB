/**
 * middleware/ipAllowList.js
 * ─────────────────────────
 * Per-workspace IP allow-listing. Pure JavaScript — no external deps.
 *
 * Runs as a gate BEFORE any workspace route, so it resolves the active
 * workspace ID on its own (from x-workspace-id header, ?workspace query
 * param, or the caller's default). Fail-open when the workspace has no
 * rules, fail-closed the moment a single CIDR is configured.
 *
 * Returns 403 with a stable error code when the client IP does not
 * match. Supports IPv4 and IPv6 CIDRs. Accepts req.ip (Express sets
 * this when `trust proxy` is configured) or socket.remoteAddress.
 *
 * Two gates. ipAllowListMiddleware() runs before any route, when the caller
 * is not known yet, so it can only check a workspace the request names.
 * ipAllowListAfterAuth() runs inside `authenticate` (core/auth.ts) and
 * checks the workspace the request will act in, named or not.
 */

import { query } from '../db.js';

const cache = new Map(); // workspaceId -> { cidrs: [...], ts }
const CACHE_MS = 30_000;
const members = new Map(); // userId -> { ids: [workspace ids, oldest first], ts }
const MEMBERS_MAX = 10_000;
// Set while the workspace tables are missing (42P01), so a deployment without
// them does not run a failing query on every request.
let tablesMissingUntil = 0;

// Paths that intentionally bypass the allow-list (auth, metadata, SCIM).
// SCIM has its own bearer token; authentication endpoints must remain
// reachable so operators can log in from new offices.
const BYPASS = [
    /^\/api\/login\b/,
    /^\/api\/auth\//,
    /^\/api\/v1\/login\b/,
    /^\/api\/v1\/auth\//,
    /^\/api\/saml\/.+\/(metadata|acs|login)\b/,
    /^\/api\/v1\/saml\/.+\/(metadata|acs|login)\b/,
];

// The full path: mounted at /api, req.path has the /api prefix stripped and
// the patterns above never matched.
const bypassed = (req: any) => {
    const path = String(req.originalUrl || req.url || '').split('?')[0];
    return BYPASS.some((rx) => rx.test(path));
};

/** A workspace the request names (x-workspace-id or ?workspace=), or 0. */
function namedWorkspaceId(req: any) {
    const n = Number(req.headers['x-workspace-id'] || req.query?.workspace || 0);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

function resolveWorkspaceId(req: any) {
    const n = namedWorkspaceId(req) || Number(req.user?.defaultWorkspaceId || 0);
    return Number.isFinite(n) && n > 0 ? n : 0;
}

/** Sends the 403 unless the client's address is in `cidrs` (no rules: open). */
function allowed(req: any, res: any, wsId: number, cidrs: string[]) {
    if (cidrs.length === 0) return true;
    const ip = (req.ip || req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
    if (!ip) {
        res.status(403).json({ error: 'ip_allowlist_no_address' });
        return false;
    }
    if (cidrs.some((c) => ipInCidr(ip, c))) return true;
    res.status(403).json({ error: 'ip_not_allowed', ip, workspace: wsId });
    return false;
}

/**
 * No workspace tables (a single-tenant install; 42P01), or an older shape of
 * them without a column used here (42703): no allow-lists either, as
 * resolveWorkspace falls back too. This gate runs inside `authenticate`, so a
 * schema it does not know must never fail every request. Remembered for a
 * while, so such a deployment does not run a failing query on every request.
 */
function tablesMissing(err: any) {
    if (err?.code !== '42P01' && err?.code !== '42703') return false;
    tablesMissingUntil = Date.now() + CACHE_MS;
    return true;
}

export function ipAllowListMiddleware() {
    return async function ipAllowList(req: any, res: any, next: any) {
        try {
            if (bypassed(req)) return next();

            const wsId = resolveWorkspaceId(req);
            if (!wsId) return next(); // nothing named — ipAllowListAfterAuth checks once the caller is known

            if (allowed(req, res, wsId, await getCidrs(wsId))) next();
        } catch (err) {
            if (tablesMissing(err)) return next();
            next(err);
        }
    };
}

/**
 * The allow-list once the caller is authenticated (core/auth.ts runs this
 * inside `authenticate`, so every authenticated route gets it). The gate above
 * only sees a workspace the request names, and the frontend names one on two
 * screens: everything else skipped the allow-list while resolveWorkspace went
 * on to serve the caller's default or first workspace from any address.
 *
 * The workspace is the one resolveWorkspace would act in: a named workspace
 * the caller belongs to (any existing one for a platform admin), otherwise the
 * caller's default or first membership. Naming a workspace the caller does not
 * belong to does not skip the check of their own.
 */
export function ipAllowListAfterAuth() {
    return async function ipAllowListForUser(req: any, res: any, next: any) {
        try {
            if (!req.user?.id || bypassed(req)) return next();
            for (const wsId of await workspacesToCheck(req)) {
                if (!allowed(req, res, wsId, await getCidrs(wsId))) return;
            }
            next();
        } catch (err) {
            if (tablesMissing(err)) return next();
            next(err);
        }
    };
}

async function workspacesToCheck(req: any) {
    if (Date.now() < tablesMissingUntil) return [];
    const named = namedWorkspaceId(req);
    const ids = await membershipsOf(req.user.id);
    // Mirrors resolveWorkspace's platform-admin rule.
    const platformAdmin = req.user.role === 'superadmin' || req.user.role === 'admin';
    const out = new Set<number>();
    if (named) out.add(named);
    if (!named || !(platformAdmin || ids.includes(named))) {
        const fallback = Number(req.user.defaultWorkspaceId) || ids[0];
        if (fallback) out.add(fallback);
    }
    return [...out];
}

/** The caller's workspace ids, oldest membership first. Cached like the rules. */
async function membershipsOf(userId: any) {
    const hit = members.get(userId);
    if (hit && Date.now() - hit.ts < CACHE_MS) return hit.ids;
    const { rows } = await query(
        `SELECT workspace_id
           FROM pgmonitoringtool.workspace_members
          WHERE user_id = $1
          ORDER BY created_at ASC`,
        [userId],
    );
    const ids = rows.map((r: any) => Number(r.workspace_id));
    if (members.size >= MEMBERS_MAX) members.delete(members.keys().next().value);
    members.set(userId, { ids, ts: Date.now() });
    return ids;
}

async function getCidrs(wsId: any) {
    if (Date.now() < tablesMissingUntil) return [];
    const hit = cache.get(wsId);
    if (hit && Date.now() - hit.ts < CACHE_MS) return hit.cidrs;
    const { rows } = await query(`SELECT cidr FROM pgmonitoringtool.ip_allowlist WHERE workspace_id = $1`, [wsId]);
    const cidrs = rows.map((r: any) => r.cidr);
    cache.set(wsId, { cidrs, ts: Date.now() });
    return cidrs;
}

/**
 * LOW-10 fix: admins can force-expire the cache when rules change so the
 * 30s window does not leak access after a revoke. Call from governance
 * routes whenever a rule is added or removed. With no argument, the
 * membership cache is cleared too.
 */
export function invalidateIpAllowListCache(wsId?: any) {
    if (wsId === undefined) {
        cache.clear();
        members.clear();
        tablesMissingUntil = 0;
    } else cache.delete(Number(wsId));
}

// ─────────────────────────────────────────────────────────────────────────────
// CIDR containment
// ─────────────────────────────────────────────────────────────────────────────
export function ipInCidr(ip: any, cidr: any) {
    if (!cidr) return false;
    const [net, bits] = cidr.split('/');
    const maskBits = bits === undefined ? (net.includes(':') ? 128 : 32) : Number(bits);
    try {
        if (ip.includes(':') || net.includes(':')) {
            return v6InCidr(ip, net, maskBits);
        }
        return v4InCidr(ip, net, maskBits);
    } catch {
        return false;
    }
}

function v4ToInt(ip: any) {
    const p = ip.split('.').map(Number);
    if (p.length !== 4 || p.some((n: any) => !Number.isInteger(n) || n < 0 || n > 255)) {
        throw new Error('invalid v4');
    }
    return (((p[0] << 24) >>> 0) + (p[1] << 16) + (p[2] << 8) + p[3]) >>> 0;
}

function v4InCidr(ip: any, net: any, bits: any) {
    const ipi = v4ToInt(ip);
    const neti = v4ToInt(net);
    if (bits === 0) return true;
    const mask = ~((1 << (32 - bits)) - 1) >>> 0;
    return (ipi & mask) === (neti & mask);
}

function v6Expand(ip: any) {
    // Expand :: and zero-fill each group.
    if (ip.includes('::')) {
        const [l, r] = ip.split('::');
        const left = l ? l.split(':') : [];
        const right = r ? r.split(':') : [];
        const missing = 8 - (left.length + right.length);
        ip = [...left, ...new Array(missing).fill('0'), ...right].join(':');
    }
    return ip
        .split(':')
        .map((g: any) => g.padStart(4, '0'))
        .join('');
}

function v6InCidr(ip: any, net: any, bits: any) {
    const ipHex = v6Expand(ip);
    const netHex = v6Expand(net);
    const chars = Math.floor(bits / 4);
    const rem = bits % 4;
    if (ipHex.slice(0, chars) !== netHex.slice(0, chars)) return false;
    if (rem === 0) return true;
    const ipNibble = parseInt(ipHex[chars], 16);
    const netNibble = parseInt(netHex[chars], 16);
    const mask = (0xf << (4 - rem)) & 0xf;
    return (ipNibble & mask) === (netNibble & mask);
}
