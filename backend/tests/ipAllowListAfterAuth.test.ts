// @ts-nocheck
/**
 * tests/ipAllowListAfterAuth.test.ts
 * ──────────────────────────────────
 * The workspace IP allow-list ran only before authentication
 * (app.use('/api') in routes/index.ts), where the caller is unknown, so it
 * checked nothing unless the request named a workspace (x-workspace-id or
 * ?workspace=). The frontend names one on two screens. A member, or anyone
 * holding their token or API key, left the header out and resolveWorkspace
 * served their workspace from any address.
 *
 * The allow-list now also runs inside `authenticate` (core/auth.ts), for the
 * workspace the request acts in, named or not.
 *
 * Run: npx tsx --test tests/ipAllowListAfterAuth.test.ts
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';

// core/auth.ts (last test) builds the admin pool; nothing connects, every
// query is stubbed.
if (!process.env.DATABASE_URL) process.env.DATABASE_URL = 'postgres://test:test@127.0.0.1:1/test';
if (!process.env.ENCRYPTION_KEY) {
    process.env.ENCRYPTION_KEY = 'test-key-' + Buffer.from('w'.repeat(40)).toString('base64');
}

const { __setQueryForTests } = await import('../db.js');
const { ipAllowListMiddleware, ipAllowListAfterAuth, invalidateIpAllowListCache } = await import(
    '../middleware/ipAllowList.js'
);
const { resolveWorkspace } = await import('../middleware/workspaceRbac.js');

// Workspace 7 only allows 10.0.0.0/24; workspace 3 has no rules.
const RULES = { 7: ['10.0.0.0/24'] };
// user id -> workspace ids, oldest membership first
const MEMBERS = { 5: [7], 6: [7, 3], 8: [], 9: [7] };
let membersTableMissing = false;
let membersColumnMissing = false;
let sql = [];

const restoreQuery = __setQueryForTests(async (text, params = []) => {
    const s = text.replace(/\s+/g, ' ').trim();
    sql.push(s);
    if (s.startsWith('SELECT cidr FROM pgmonitoringtool.ip_allowlist')) {
        return { rows: (RULES[params[0]] || []).map((cidr) => ({ cidr })) };
    }
    if (membersTableMissing && s.includes('pgmonitoringtool.workspace_members')) {
        throw Object.assign(new Error('relation "pgmonitoringtool.workspace_members" does not exist'), { code: '42P01' });
    }
    if (membersColumnMissing && s.includes('pgmonitoringtool.workspace_members')) {
        throw Object.assign(new Error('column "created_at" does not exist'), { code: '42703' });
    }
    if (s.startsWith('SELECT workspace_id FROM pgmonitoringtool.workspace_members')) {
        return { rows: (MEMBERS[params[0]] || []).map((id) => ({ workspace_id: id })) };
    }
    // resolveWorkspace: first membership, then membership of a named workspace.
    if (s.startsWith('SELECT workspace_id, role FROM pgmonitoringtool.workspace_members')) {
        const ids = MEMBERS[params[0]] || [];
        return { rows: ids.length ? [{ workspace_id: ids[0], role: 'editor' }] : [] };
    }
    if (s.startsWith('SELECT role FROM pgmonitoringtool.workspace_members')) {
        return { rows: (MEMBERS[params[1]] || []).includes(Number(params[0])) ? [{ role: 'editor' }] : [] };
    }
    if (s.startsWith('SELECT id FROM pgmonitoringtool.workspaces')) return { rows: [{ id: params[0] }] };
    if (s.startsWith('INSERT')) return { rows: [] }; // impersonation audit
    throw new Error(`ipAllowListAfterAuth test: unexpected SQL: ${s}`);
});
after(() => restoreQuery());
beforeEach(() => {
    invalidateIpAllowListCache();
    membersTableMissing = false;
    membersColumnMissing = false;
    sql = [];
});

/** The server's order: the /api-wide gate, then a route's authenticate (as core/auth.ts composes it). */
function makeApp(user) {
    const app = express();
    app.set('trust proxy', true); // the test picks the client address
    app.use('/api', ipAllowListMiddleware());
    const afterAuth = ipAllowListAfterAuth();
    const authenticate = (req, res, next) => {
        req.user = user;
        afterAuth(req, res, next);
    };
    app.get('/api/workbench/saved-queries', authenticate, resolveWorkspace, (req, res) =>
        res.json({ workspace: req.workspace }),
    );
    app.get('/api/connections', authenticate, (_req, res) => res.json([]));
    app.get('/api/auth/me', authenticate, (_req, res) => res.json({ ok: true }));
    return app;
}

const get = (app, path, ip, headers = {}) => request(app).get(path).set('x-forwarded-for', ip).set(headers);

test('no workspace named: the workspace resolveWorkspace serves is checked', async () => {
    const app = makeApp({ id: 5, role: 'viewer' });

    const blocked = await get(app, '/api/workbench/saved-queries', '8.8.8.8');
    assert.equal(blocked.status, 403);
    assert.deepEqual(blocked.body, { error: 'ip_not_allowed', ip: '8.8.8.8', workspace: 7 });

    const inside = await get(app, '/api/workbench/saved-queries', '10.0.0.42');
    assert.equal(inside.status, 200);
    assert.equal(inside.body.workspace.id, 7);

    // Routes that are not workspace-scoped are covered too.
    assert.equal((await get(app, '/api/connections', '8.8.8.8')).status, 403);
    // Naming the workspace was already checked before authentication.
    assert.equal((await get(app, '/api/connections', '8.8.8.8', { 'x-workspace-id': '7' })).status, 403);
});

test("naming a workspace the caller does not belong to does not skip their own", async () => {
    const app = makeApp({ id: 5, role: 'viewer' });
    const r = await get(app, '/api/connections', '8.8.8.8', { 'x-workspace-id': '999' });
    assert.equal(r.status, 403);
    assert.equal(r.body.workspace, 7);
    assert.equal((await get(app, '/api/connections?workspace=999', '8.8.8.8')).status, 403);
});

test('a named workspace the caller belongs to is the one checked', async () => {
    const app = makeApp({ id: 6, role: 'viewer' }); // member of 7 (first) and 3
    const named = await get(app, '/api/workbench/saved-queries', '8.8.8.8', { 'x-workspace-id': '3' });
    assert.equal(named.status, 200);
    assert.equal(named.body.workspace.id, 3);
    assert.equal((await get(app, '/api/workbench/saved-queries', '8.8.8.8')).status, 403, 'unnamed: their first, 7');
});

test("a platform admin naming a workspace is checked against that workspace's rules", async () => {
    const app = makeApp({ id: 9, role: 'admin' }); // member of 7
    assert.equal((await get(app, '/api/connections', '8.8.8.8', { 'x-workspace-id': '3' })).status, 200);
    assert.equal((await get(app, '/api/connections', '8.8.8.8')).status, 403);
});

test('nothing to check: no memberships, or no workspace tables at all', async () => {
    assert.equal((await get(makeApp({ id: 8, role: 'viewer' }), '/api/connections', '8.8.8.8')).status, 200);

    membersTableMissing = true;
    sql = [];
    const app = makeApp({ id: 5, role: 'viewer' });
    assert.equal((await get(app, '/api/connections', '8.8.8.8')).status, 200);
    assert.equal((await get(app, '/api/connections', '8.8.8.8')).status, 200);
    const lookups = sql.filter((s) => s.includes('workspace_members'));
    assert.equal(lookups.length, 1, 'a missing table is remembered, not queried on every request');
});

test('an older workspace_members without a column it reads never fails every request', async () => {
    // This gate runs inside `authenticate`: on a database whose workspace tables
    // predate migration 0001's shape (42703), it must let requests through, not 500.
    membersColumnMissing = true;
    const app = makeApp({ id: 5, role: 'viewer' });
    assert.equal((await get(app, '/api/connections', '8.8.8.8')).status, 200);
    assert.equal((await get(app, '/api/auth/me', '8.8.8.8')).status, 200);
});

test('the auth endpoints stay reachable from anywhere', async () => {
    const app = makeApp({ id: 5, role: 'viewer' });
    assert.equal((await get(app, '/api/auth/me', '8.8.8.8')).status, 200);
    assert.equal((await get(app, '/api/auth/me', '8.8.8.8', { 'x-workspace-id': '7' })).status, 200);
});

test("core/auth's authenticate runs the allow-list for every authenticated route", async () => {
    const { pool: adminPool } = await import('../core/adminPool.js');
    const { authenticate } = await import('../core/auth.js');
    const originalQuery = adminPool.query;
    adminPool.query = async (text) => {
        const s = text.replace(/\s+/g, ' ').trim();
        if (s.startsWith('SELECT u.*, k.scope')) {
            return {
                rows: [
                    {
                        id: 5,
                        username: 'eve',
                        role: 'viewer',
                        status: 'active',
                        allowed_screens: [],
                        access_level: 'read',
                        api_key_scope: 'read:all',
                        api_key_prefix: 'pk_test',
                    },
                ],
            };
        }
        if (s.startsWith('UPDATE pgmonitoringtool.user_api_keys')) return { rows: [] };
        if (s.startsWith('SELECT must_change_password')) return { rows: [{ must_change_password: false }] };
        throw new Error(`unexpected admin SQL: ${s}`);
    };
    try {
        const app = express();
        app.set('trust proxy', true);
        app.get('/api/connections', authenticate, (_req, res) => res.json([]));
        const call = (ip) => request(app).get('/api/connections').set('x-api-key', 'pk_test_key').set('x-forwarded-for', ip);

        const blocked = await call('8.8.8.8');
        assert.equal(blocked.status, 403);
        assert.equal(blocked.body.error, 'ip_not_allowed');
        assert.equal((await call('10.0.0.9')).status, 200);
    } finally {
        adminPool.query = originalQuery;
    }
});
