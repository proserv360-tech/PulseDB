/**
 * tests/adminOnlyRoutes.test.ts
 * ─────────────────────────────
 * Routes that change global or shared state and were open to every signed-in
 * user. Each now requires the 'admin' or 'super_admin' platform role:
 *
 *   - POST /api/alerts/rules, POST /api/alerts/rules/:id, DELETE /api/alerts/rules/:id
 *     (global alert rules; update and delete also leave workspace rules alone)
 *   - POST /api/admin/cache/clear and GET /api/admin/cache/stats
 *   - POST /api/agent/findings/:id/status and POST /api/agent/sweep
 *   - POST /api/mongodb/insert|update|delete|import, and /aggregate with $out/$merge
 *
 * Run: npx tsx --test tests/adminOnlyRoutes.test.ts
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';

import registerAlertRoutes from '../routes/platform/alertRoutes.js';
import adminRoutes from '../routes/adminRoutes.js';
import agentFindingsRoutes from '../routes/agentFindingsRoutes.js';
import mongoRoutes from '../routes/mongoRoutes.js';

const authAs = (role: string) => (req: any, _res: any, next: any) => { req.user = { id: 3, role }; next(); };

describe('global alert rules: /api/alerts/rules', () => {
    const calls: Array<{ sql: string; params: any[] }> = [];
    const pool = {
        query: async (sql: string, params: any[] = []) => {
            calls.push({ sql, params });
            if (/^\s*INSERT/.test(sql)) return { rows: [{ id: 11 }], rowCount: 1 };
            return { rows: [], rowCount: 1 };
        },
    };

    const makeApp = (role: string) => {
        const app = express();
        app.use(express.json());
        registerAlertRoutes(app, { pool, authenticate: authAs(role) });
        return app;
    };
    const rule = { name: 'r', metric: 'cpu', condition: '>', threshold: 90 };

    it('a non-admin gets 403 on create, update and delete, and nothing is written', async () => {
        const before = calls.length;
        assert.equal((await request(makeApp('analyst')).post('/api/alerts/rules').send(rule)).status, 403);
        assert.equal((await request(makeApp('analyst')).post('/api/alerts/rules/11').send(rule)).status, 403);
        assert.equal((await request(makeApp('analyst')).delete('/api/alerts/rules/11')).status, 403);
        assert.equal(calls.length, before);
    });

    // Global rules only, whether or not the table has a workspace_id column.
    const GLOBAL_ONLY = /\(to_jsonb\(r\) ->> 'workspace_id'\) IS NULL/;

    it('an admin can create, update and delete; update and delete skip workspace rules', async () => {
        assert.equal((await request(makeApp('admin')).post('/api/alerts/rules').send(rule)).status, 200);
        assert.equal((await request(makeApp('admin')).post('/api/alerts/rules/11').send(rule)).status, 200);
        assert.match(calls[calls.length - 1].sql, GLOBAL_ONLY);
        assert.equal((await request(makeApp('super_admin')).delete('/api/alerts/rules/11')).status, 200);
        assert.match(calls[calls.length - 1].sql, GLOBAL_ONLY);
    });

    it('reading the rules stays open, and lists only the rules these writes can change', async () => {
        assert.equal((await request(makeApp('viewer')).get('/api/alerts/rules')).status, 200);
        assert.match(calls[calls.length - 1].sql, GLOBAL_ONLY);
    });
});

describe('response cache: /api/admin/cache/*', () => {
    const cache: any = { cleared: false, stats: () => ({ keys: 1 }), clear() { this.cleared = true; } };
    const makeApp = (role: string) => {
        const app = express();
        app.use('/api', adminRoutes(authAs(role), () => (_q: any, _s: any, n: any) => n(), { CACHE_TTL: {} }, null, cache, () => {}));
        return app;
    };

    it('a non-admin gets 403 on clear and stats, and the cache is untouched', async () => {
        assert.equal((await request(makeApp('developer')).post('/api/admin/cache/clear')).status, 403);
        assert.equal((await request(makeApp('developer')).get('/api/admin/cache/stats')).status, 403);
        assert.equal(cache.cleared, false);
    });

    it('an admin can clear it', async () => {
        assert.equal((await request(makeApp('admin')).post('/api/admin/cache/clear')).status, 200);
        assert.equal(cache.cleared, true);
    });
});

describe('agent findings: status changes and sweeps', () => {
    const pool = { query: async (_sql: string, params: any[]) => ({ rows: [{ id: params[0], status: params[1] }] }) };
    const makeApp = (role: string) => {
        const app = express();
        app.use(express.json());
        app.use('/api', agentFindingsRoutes(pool, authAs(role)));
        return app;
    };

    it('a viewer gets 403 on status and sweep', async () => {
        assert.equal((await request(makeApp('viewer')).post('/api/agent/findings/1/status').send({ status: 'resolved' })).status, 403);
        assert.equal((await request(makeApp('viewer')).post('/api/agent/sweep')).status, 403);
    });

    it('an admin can resolve a finding', async () => {
        const res = await request(makeApp('admin')).post('/api/agent/findings/1/status').send({ status: 'resolved' });
        assert.equal(res.status, 200);
        assert.equal(res.body.status, 'resolved');
    });
});

describe('MongoDB writes', () => {
    function makeApp(role: string) {
        const ops: string[] = [];
        const collection = () => ({
            insertOne: async () => { ops.push('insertOne'); return { insertedId: 1, acknowledged: true }; },
            insertMany: async () => { ops.push('insertMany'); return { insertedCount: 1, insertedIds: {} }; },
            updateMany: async () => { ops.push('updateMany'); return { modifiedCount: 1, matchedCount: 1, acknowledged: true }; },
            deleteMany: async () => { ops.push('deleteMany'); return { deletedCount: 2, acknowledged: true }; },
            aggregate: () => { ops.push('aggregate'); return { toArray: async () => [] }; },
        });
        const getMongoClient = async () => ({ client: {}, db: { collection } });
        const app = express();
        app.use(express.json());
        app.use(mongoRoutes(null, authAs(role), getMongoClient, []));
        return { app, ops };
    }

    it('a viewer gets 403 on insert, update, delete and import, and nothing runs', async () => {
        const { app, ops } = makeApp('viewer');
        assert.equal((await request(app).post('/api/mongodb/insert').send({ collection: 'c', document: {} })).status, 403);
        assert.equal((await request(app).post('/api/mongodb/update').send({ collection: 'c', update: { $set: { a: 1 } } })).status, 403);
        assert.equal((await request(app).post('/api/mongodb/delete').send({ collection: 'c', filter: {} })).status, 403);
        assert.equal((await request(app).post('/api/mongodb/import').send({ collection: 'c', documents: [{}] })).status, 403);
        assert.deepEqual(ops, []);
    });

    it('a viewer may aggregate, but not with $out or $merge', async () => {
        const { app, ops } = makeApp('viewer');
        assert.equal((await request(app).post('/api/mongodb/aggregate').send({ collection: 'c', pipeline: [{ $match: {} }] })).status, 200);
        assert.equal((await request(app).post('/api/mongodb/aggregate').send({ collection: 'c', pipeline: [{ $match: {} }, { $out: 'x' }] })).status, 403);
        assert.equal((await request(app).post('/api/mongodb/aggregate').send({ collection: 'c', pipeline: [{ $merge: { into: 'x' } }] })).status, 403);
        assert.deepEqual(ops, ['aggregate']);
    });

    it('an admin can delete', async () => {
        const { app, ops } = makeApp('admin');
        const res = await request(app).post('/api/mongodb/delete').send({ collection: 'c', filter: {} });
        assert.equal(res.status, 200);
        assert.equal(res.body.deletedCount, 2);
        assert.deepEqual(ops, ['deleteMany']);
    });
});
