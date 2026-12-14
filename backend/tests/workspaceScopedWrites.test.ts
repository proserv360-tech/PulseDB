/**
 * tests/workspaceScopedWrites.test.ts
 * ───────────────────────────────────
 * Writes that must stay inside the caller's workspace (or connection):
 *
 *   - PATCH /saved-queries/:id and /snippets/:id: a body `workspaceId` / `id`
 *     used to override the trusted values (mass assignment).
 *   - POST /alerts/dsl/rules (update) and DELETE /alerts/dsl/rules/:id used to
 *     match the rule by id alone.
 *   - POST /marketplace/dashboards and /marketplace/plugins/publish used to
 *     overwrite another publisher's slug.
 *   - /backups/pitr/* accepted any connectionId.
 *
 * resolveWorkspace runs for real, with db.js's query stubbed. User 1 is an
 * owner of workspace 1 only; other workspaces' rows belong to workspace 2.
 *
 * Run: npx tsx --test tests/workspaceScopedWrites.test.ts
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';

import { __setQueryForTests } from '../db.js';
import workbenchRoutes from '../routes/workbenchRoutes.js';
import alertDslRoutes from '../routes/alertDslRoutes.js';
import pluginRoutes from '../routes/pluginRoutes.js';
import backupRoutes from '../routes/backupRoutes.js';

const USER = { id: 1, role: 'developer', username: 'u1' };
const auth = (req: any, _res: any, next: any) => { req.user = USER; next(); };

// Rows the stubbed database knows about.
const alertRules = [{ id: 42, workspace_id: 2 }, { id: 7, workspace_id: 1 }];
const dashboards = [{ slug: 'theirs', workspace_id: 2 }];
const plugins = [{ slug: 'their-plugin', published_by: 2 }];
const dbCalls: Array<{ sql: string; params: any[] }> = [];

let restore: () => void;
before(() => {
    restore = __setQueryForTests(async (text: string, params: any[] = []) => {
        const sql = text.replace(/\s+/g, ' ').trim();
        dbCalls.push({ sql, params });
        if (sql.includes('FROM pgmonitoringtool.workspace_members')) {
            return { rows: params[0] === USER.id ? [{ workspace_id: 1, role: 'owner' }] : [] };
        }
        if (sql.startsWith('UPDATE pgmonitoringtool.alert_rules')) {
            const hit = alertRules.find((r) => r.id === Number(params[0]) && r.workspace_id === params[10]);
            return { rows: [], rowCount: hit ? 1 : 0 };
        }
        if (sql.startsWith('DELETE FROM pgmonitoringtool.alert_rules')) {
            const hit = alertRules.find((r) => r.id === Number(params[0]) && r.workspace_id === params[1]);
            return { rows: [], rowCount: hit ? 1 : 0 };
        }
        if (sql.startsWith('INSERT INTO pgmonitoringtool.shared_dashboards')) {
            // ON CONFLICT ... DO UPDATE ... WHERE shared_dashboards.workspace_id = EXCLUDED.workspace_id
            assert.match(sql, /WHERE shared_dashboards\.workspace_id = EXCLUDED\.workspace_id/);
            const existing = dashboards.find((d) => d.slug === params[0]);
            if (existing && existing.workspace_id !== params[6]) return { rows: [] };
            return { rows: [{ slug: params[0], name: params[1] }] };
        }
        if (sql.startsWith('INSERT INTO pgmonitoringtool.plugins')) {
            assert.match(sql, /WHERE plugins\.published_by = EXCLUDED\.published_by/);
            const existing = plugins.find((p) => p.slug === params[0]);
            if (existing && existing.published_by !== params[6]) return { rows: [] };
            return { rows: [{ id: 1, slug: params[0], version: params[4] }] };
        }
        if (sql.startsWith('INSERT INTO pgmonitoringtool.base_backups') || sql.startsWith('INSERT INTO pgmonitoringtool.wal_archive')) {
            return { rows: [{ id: 99 }] };
        }
        return { rows: [] };
    });
});
after(() => restore());

function app(router: any) {
    const a = express();
    a.use(express.json());
    a.use('/api', router);
    return a;
}

describe('workbench PATCH ignores workspaceId / id in the body', () => {
    function recordingPool() {
        const calls: Array<{ sql: string; params: any[] }> = [];
        return { calls, query: async (sql: string, params: any[]) => { calls.push({ sql, params }); return { rows: [{ id: params[1] }] }; } };
    }

    it('saved query: the UPDATE matches the caller\'s workspace and the URL id', async () => {
        const pool = recordingPool();
        const res = await request(app(workbenchRoutes(pool, auth)))
            .patch('/api/saved-queries/5')
            .send({ workspaceId: 7, id: 42, sql: 'select 1' });
        assert.equal(res.status, 200);
        assert.equal(pool.calls.length, 1);
        assert.deepEqual(pool.calls[0].params.slice(0, 2), [1, 5]);
    });

    it('snippet: the same', async () => {
        const pool = recordingPool();
        const res = await request(app(workbenchRoutes(pool, auth)))
            .patch('/api/snippets/5')
            .send({ workspaceId: 7, id: 42, body: 'select 1' });
        assert.equal(res.status, 200);
        assert.deepEqual(pool.calls[0].params.slice(0, 2), [1, 5]);
    });
});

describe('alert DSL rules are scoped to the caller\'s workspace', () => {
    const body = (id: number) => ({ id, name: 'r', expression: 'cpu_pct > 90', slackWebhook: 'https://hooks.example/x' });

    it("updating another workspace's rule is a 404", async () => {
        const res = await request(app(alertDslRoutes(null, auth))).post('/api/alerts/dsl/rules').send(body(42));
        assert.equal(res.status, 404);
        const upd = dbCalls.filter((c) => c.sql.startsWith('UPDATE pgmonitoringtool.alert_rules')).pop()!;
        assert.match(upd.sql, /WHERE id = \$1 AND workspace_id = \$11/);
        assert.equal(upd.params[10], 1);
    });

    it('updating an own rule still works', async () => {
        const res = await request(app(alertDslRoutes(null, auth))).post('/api/alerts/dsl/rules').send(body(7));
        assert.equal(res.status, 200);
        assert.equal(res.body.id, 7);
    });

    it("deleting another workspace's rule is a 404; an own rule deletes", async () => {
        const other = await request(app(alertDslRoutes(null, auth))).delete('/api/alerts/dsl/rules/42');
        assert.equal(other.status, 404);
        const own = await request(app(alertDslRoutes(null, auth))).delete('/api/alerts/dsl/rules/7');
        assert.equal(own.status, 200);
    });
});

describe('marketplace slugs belong to their publisher', () => {
    it("publishing a dashboard over another workspace's slug is a 409", async () => {
        const res = await request(app(pluginRoutes(null, auth)))
            .post('/api/marketplace/dashboards')
            .send({ slug: 'theirs', name: 'mine now', definition: { layout: [] } });
        assert.equal(res.status, 409);
    });

    it('a new dashboard slug publishes', async () => {
        const res = await request(app(pluginRoutes(null, auth)))
            .post('/api/marketplace/dashboards')
            .send({ slug: 'mine', name: 'mine', definition: { layout: [] } });
        assert.equal(res.status, 201);
    });

    const manifest = (slug: string) => ({
        slug,
        name: 'p',
        version: '1.0.0',
        minPulseDBApi: '1',
        capabilities: ['dashboard'],
        contributions: [{ type: 'dashboard', slug: 'd', definition: { layout: [] } }],
    });

    it("publishing a plugin over another publisher's slug is a 409", async () => {
        const res = await request(app(pluginRoutes(null, auth)))
            .post('/api/marketplace/plugins/publish')
            .send(manifest('their-plugin'));
        assert.equal(res.status, 409);
    });

    it('a new plugin slug publishes', async () => {
        const res = await request(app(pluginRoutes(null, auth)))
            .post('/api/marketplace/plugins/publish')
            .send(manifest('my-plugin'));
        assert.equal(res.status, 201);
    });
});

describe('PITR routes require the caller to own the connection', () => {
    // Connection 3 is the caller's; anything else resolves to "not found".
    const resolveConn = async (connectionId: any, userId: any) => {
        if (Number(connectionId) === 3 && userId === USER.id) return { id: 3 };
        throw new Error(`Connection ${connectionId} not found`);
    };
    const router = () => backupRoutes(null, auth, resolveConn);
    const wal = (connectionId: number) => ({
        connectionId,
        segment: '000000010000000000000001',
        startTime: '2026-01-01T00:00:00Z',
        endTime: '2026-01-01T00:01:00Z',
    });

    it("writing a base backup for another user's connection is a 404", async () => {
        const before = dbCalls.length;
        const res = await request(app(router()))
            .post('/api/backups/pitr/base')
            .send({ connectionId: 8, artifactUri: 's3://evil/backup' });
        assert.equal(res.status, 404);
        assert.equal(dbCalls.slice(before).some((c) => c.sql.includes('base_backups')), false);
    });

    it("writing a WAL segment for another user's connection is a 404", async () => {
        const before = dbCalls.length;
        const res = await request(app(router())).post('/api/backups/pitr/wal').send(wal(8));
        assert.equal(res.status, 404);
        assert.equal(dbCalls.slice(before).some((c) => c.sql.includes('wal_archive')), false);
    });

    it("reading another user's recovery window or plan is a 404", async () => {
        const w = await request(app(router())).get('/api/backups/pitr/window?connectionId=8');
        assert.equal(w.status, 404);
        const p = await request(app(router())).get('/api/backups/pitr/plan?connectionId=8&target=2026-01-01T00:00:00Z');
        assert.equal(p.status, 404);
    });

    it('the owner can still write both', async () => {
        const base = await request(app(router())).post('/api/backups/pitr/base').send({ connectionId: 3 });
        assert.equal(base.status, 201);
        const seg = await request(app(router())).post('/api/backups/pitr/wal').send(wal(3));
        assert.equal(seg.status, 201);
    });
});
