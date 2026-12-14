/**
 * tests/ownerScopedRoutes.test.ts
 * ───────────────────────────────
 * Routes that act on something one user owns, and used to act for anyone:
 *
 *   - DELETE /api/api-keys/:id revoked any user's key.
 *   - POST /api/incidents/:id/{acknowledge,status,fix} changed incidents on
 *     other users' (private) connections. Reads now follow the same rule:
 *     GET /api/incidents listed every incident, offering buttons that then
 *     failed, and an incident whose connection was deleted could no longer be
 *     closed by anyone but an admin.
 *   - /api/regression/* kept one global map of plan baselines, so users could
 *     list, compare against and delete each other's plans.
 *
 * Run: npx tsx --test tests/ownerScopedRoutes.test.ts
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';

import sessionRoutes from '../routes/sessionRoutes.js';
import incidentRoutes from '../routes/incidentRoutes.js';
import registerPlanRegressionRoutes from '../routes/postgres/planRegressionRoutes.js';
import { requireRole } from '../middleware/authenticate.js';

const USER_A = { id: 1, role: 'developer', username: 'alice' };
const USER_B = { id: 2, role: 'developer', username: 'bob' };
const ADMIN = { id: 9, role: 'admin', username: 'root' };
const authAs = (user: any) => (req: any, _res: any, next: any) => { req.user = user; next(); };

describe('DELETE /api/api-keys/:id', () => {
    // user_api_keys with the same owner rule as the SQL: `$3::int IS NULL OR user_id = $3`.
    function fakePool() {
        const keys = [{ id: 5, user_id: USER_A.id, status: 'active' }];
        return {
            keys,
            query: async (sql: string, params: any[] = []) => {
                if (sql.includes('UPDATE') && sql.includes('user_api_keys')) {
                    const key = keys.find((k) => k.id === Number(params[0]) && k.status === 'active');
                    const owner = params[2];
                    if (!key || (owner !== null && owner !== undefined && key.user_id !== Number(owner))) return { rowCount: 0, rows: [] };
                    key.status = 'revoked';
                    return { rowCount: 1, rows: [] };
                }
                return { rowCount: 0, rows: [] }; // audit log insert
            },
        };
    }
    const makeApp = (user: any, pool: any) => {
        const app = express();
        app.use('/api', sessionRoutes(pool, authAs(user), () => (_q: any, _s: any, n: any) => n(), requireRole));
        return app;
    };

    it("user B gets 404 revoking user A's key, which stays active", async () => {
        const pool = fakePool();
        const res = await request(makeApp(USER_B, pool)).delete('/api/api-keys/5');
        assert.equal(res.status, 404);
        assert.equal(pool.keys[0].status, 'active');
    });

    it('the owner can revoke it', async () => {
        const pool = fakePool();
        const res = await request(makeApp(USER_A, pool)).delete('/api/api-keys/5');
        assert.equal(res.status, 200);
        assert.equal(pool.keys[0].status, 'revoked');
    });

    it('an admin can revoke it', async () => {
        const pool = fakePool();
        const res = await request(makeApp(ADMIN, pool)).delete('/api/api-keys/5');
        assert.equal(res.status, 200);
        assert.equal(pool.keys[0].status, 'revoked');
    });
});

describe('/api/incidents', () => {
    // Connection 3 is user A's, 4 is user B's, 9 was deleted. INC-1 is on 3,
    // INC-2 on no connection, INC-3 on the deleted 9, INC-4 on 4.
    const OWNER: Record<number, number> = { 3: USER_A.id, 4: USER_B.id };
    // What the visibility condition (services/incidentService.ts visibleToSql)
    // selects: no scope, no connection, a deleted connection, or the user's own.
    const visible = (inc: any, userId: any) =>
        userId === null || inc.connection_id === null || !(inc.connection_id in OWNER) || OWNER[inc.connection_id] === userId;
    function fakePool() {
        const writes: string[] = [];
        const incidents = [
            { id: 'INC-1', connection_id: 3, status: 'open', fix_status: 'pending' },
            { id: 'INC-2', connection_id: null, status: 'open', fix_status: 'pending' },
            { id: 'INC-3', connection_id: 9, status: 'open', fix_status: 'pending' },
            { id: 'INC-4', connection_id: 4, status: 'open', fix_status: 'pending' },
        ];
        return {
            writes,
            query: async (sql: string, params: any[] = []) => {
                const scoped = /NOT EXISTS \(SELECT 1 FROM pgmonitoringtool\.pulsedb_connections c/.test(sql);
                if (/^\s*SELECT \* FROM pgmonitoringtool\.incidents WHERE id = \$1/.test(sql)) {
                    const inc = incidents.find((i) => i.id === params[0]);
                    return { rows: inc && visible(inc, scoped ? params[1] : null) ? [inc] : [] };
                }
                if (/^\s*SELECT id, title/.test(sql)) {
                    // listIncidents: the scope is the parameter before the limit.
                    return { rows: incidents.filter((i) => visible(i, scoped ? params[params.length - 2] : null)) };
                }
                if (sql.includes('incident_audit_trail') && !/INSERT/.test(sql)) return { rows: [{ id: 1, action: 'created' }] };
                if (/UPDATE|INSERT/.test(sql)) writes.push(sql);
                const target = incidents.find((i) => i.id === params[0]) || incidents[0];
                return { rows: [{ ...target }] };
            },
        };
    }
    const makeApp = (user: any, pool: any) => {
        const app = express();
        app.use(express.json());
        app.use('/api', incidentRoutes(pool, authAs(user), () => false, () => {}));
        return app;
    };

    it('the list shows a user their own incidents, connection-less ones and those of deleted connections', async () => {
        const ids = async (user: any) =>
            (await request(makeApp(user, fakePool())).get('/api/incidents')).body.map((i: any) => i.id).sort();
        assert.deepEqual(await ids(USER_B), ['INC-2', 'INC-3', 'INC-4']);
        assert.deepEqual(await ids(USER_A), ['INC-1', 'INC-2', 'INC-3']);
        assert.deepEqual(await ids(ADMIN), ['INC-1', 'INC-2', 'INC-3', 'INC-4']);
    });

    it("user B gets 404 reading user A's incident and its audit trail; user A gets them", async () => {
        const pool = fakePool();
        assert.equal((await request(makeApp(USER_B, pool)).get('/api/incidents/INC-1')).status, 404);
        assert.equal((await request(makeApp(USER_B, pool)).get('/api/incidents/INC-1/audit')).status, 404);
        assert.equal((await request(makeApp(USER_A, pool)).get('/api/incidents/INC-1')).status, 200);
        assert.equal((await request(makeApp(USER_A, pool)).get('/api/incidents/INC-1/audit')).status, 200);
    });

    it('an incident whose connection was deleted can still be acknowledged and resolved', async () => {
        const pool = fakePool();
        const app = makeApp(USER_A, pool);
        assert.equal((await request(app).post('/api/incidents/INC-3/acknowledge')).status, 200);
        assert.equal((await request(app).post('/api/incidents/INC-3/status').send({ status: 'resolved' })).status, 200);
    });

    it("user B gets 404 on acknowledge, status and fix for user A's incident, and nothing is written", async () => {
        const pool = fakePool();
        const app = makeApp(USER_B, pool);
        assert.equal((await request(app).post('/api/incidents/INC-1/acknowledge')).status, 404);
        assert.equal((await request(app).post('/api/incidents/INC-1/status').send({ status: 'resolved' })).status, 404);
        assert.equal((await request(app).post('/api/incidents/INC-1/fix').send({ fixStatus: 'applied', sqlRun: 'x' })).status, 404);
        assert.deepEqual(pool.writes, []);
    });

    it('user A can change the status', async () => {
        const pool = fakePool();
        const res = await request(makeApp(USER_A, pool)).post('/api/incidents/INC-1/status').send({ status: 'resolved' });
        assert.equal(res.status, 200);
        assert.equal(pool.writes.length > 0, true);
    });

    it('an admin can change the status', async () => {
        const pool = fakePool();
        const res = await request(makeApp(ADMIN, pool)).post('/api/incidents/INC-1/status').send({ status: 'resolved' });
        assert.equal(res.status, 200);
    });
});

describe('/api/regression baselines', () => {
    // EXPLAIN returns a fixed plan; the cost differs per connection so the
    // baseline that /compare picks up is visible in the response.
    const reqPool = async (req: any) => ({
        connect: async () => ({
            query: async (sql: string) =>
                sql.startsWith('EXPLAIN')
                    ? { rows: [{ 'QUERY PLAN': [{ Plan: { 'Total Cost': Number(req.query.connectionId || 1) * 10 } }] }] }
                    : { rows: [] },
            release: () => {},
        }),
    });
    const app = express();
    app.use(express.json());
    const auth = (req: any, _res: any, next: any) => {
        req.user = req.headers['x-user'] === 'b' ? USER_B : USER_A;
        next();
    };
    registerPlanRegressionRoutes(app, { authenticate: auth, reqPool });
    const query = 'SELECT * FROM orders WHERE id = 1';

    it("user B cannot see, compare against or delete user A's baseline", async () => {
        const cap = await request(app).post('/api/regression/capture?connectionId=1').send({ query, label: 'A plan' });
        assert.equal(cap.status, 200);
        const fp = cap.body.fingerprint;

        const listB = await request(app).get('/api/regression/baselines?connectionId=1').set('x-user', 'b');
        assert.deepEqual(listB.body, []);

        const cmpB = await request(app).post('/api/regression/compare?connectionId=1').set('x-user', 'b').send({ query });
        assert.equal(cmpB.body.status, 'no_baseline');
        assert.equal(cmpB.body.baseline, undefined);

        await request(app).delete(`/api/regression/baselines/${encodeURIComponent(fp)}?connectionId=1`).set('x-user', 'b');
        const listA = await request(app).get('/api/regression/baselines?connectionId=1');
        assert.equal(listA.body.length, 1);
        assert.equal(listA.body[0].fingerprint, fp);
        assert.equal(listA.body[0].label, 'A plan');
    });

    it('a baseline is tied to the connection it was captured on', async () => {
        const cmp = await request(app).post('/api/regression/compare?connectionId=2').send({ query });
        assert.equal(cmp.body.status, 'no_baseline');
        const same = await request(app).post('/api/regression/compare?connectionId=1').send({ query });
        assert.equal(same.body.status, 'ok');
        assert.equal(same.body.baseline.label, 'A plan');
    });

    it('the owner can delete their baseline', async () => {
        const listA = await request(app).get('/api/regression/baselines?connectionId=1');
        const fp = listA.body[0].fingerprint;
        await request(app).delete(`/api/regression/baselines/${encodeURIComponent(fp)}?connectionId=1`);
        const after = await request(app).get('/api/regression/baselines?connectionId=1');
        assert.deepEqual(after.body, []);
    });
});
