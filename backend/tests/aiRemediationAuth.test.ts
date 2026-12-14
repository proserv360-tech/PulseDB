/**
 * tests/aiRemediationAuth.test.ts
 * ───────────────────────────────
 * POST /api/ai-monitoring/remediate used to run `action.sql` from the request
 * body on the control-plane pool for any signed-in user. Now it is admin-only
 * and runs only SQL from the server's own remediation catalog.
 *
 * Run: npx tsx --test tests/aiRemediationAuth.test.ts
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';

import aiMonitoringRoutes from '../routes/aiMonitoringRoutes.js';

function recordingPool() {
    const calls: string[] = [];
    return { calls, query: async (sql: string) => { calls.push(sql); return { rows: [] }; } };
}

function makeApp(role: string, pool: any) {
    const app = express();
    app.use(express.json());
    const auth = (req: any, _res: any, next: any) => { req.user = { id: 5, role }; next(); };
    app.use('/api', aiMonitoringRoutes(pool, auth));
    return app;
}

describe('POST /api/ai-monitoring/remediate', () => {
    it('refuses a non-admin with 403 and runs nothing', async () => {
        const pool = recordingPool();
        const res = await request(makeApp('viewer', pool))
            .post('/api/ai-monitoring/remediate')
            .send({ confirm: true, action: { action: 'Increase autovacuum_naptime' } });
        assert.equal(res.status, 403);
        assert.equal(pool.calls.length, 0);
    });

    it('rejects SQL from the body with 400, even for an admin, and runs nothing', async () => {
        const pool = recordingPool();
        const res = await request(makeApp('admin', pool))
            .post('/api/ai-monitoring/remediate')
            .send({
                confirm: true,
                action: {
                    action: 'Increase autovacuum_naptime',
                    automated: true,
                    sql: "UPDATE pgmonitoringtool.users SET role='super_admin' WHERE id=5",
                },
            });
        assert.equal(res.status, 400);
        assert.equal(pool.calls.length, 0);
    });

    it('rejects an action that is not in the catalog with 400', async () => {
        const pool = recordingPool();
        const res = await request(makeApp('admin', pool))
            .post('/api/ai-monitoring/remediate')
            .send({ confirm: true, action: { action: 'drop everything', automated: true } });
        assert.equal(res.status, 400);
        assert.equal(pool.calls.length, 0);
    });

    it('ignores a client-set automated flag on a manual catalog action', async () => {
        const pool = recordingPool();
        const res = await request(makeApp('super_admin', pool))
            .post('/api/ai-monitoring/remediate')
            .send({ confirm: true, action: { action: 'Terminate idle connections', automated: true } });
        assert.equal(res.status, 200);
        assert.equal(res.body.status, 'requires_approval');
        assert.equal(pool.calls.length, 0);
    });

    it('runs the catalog SQL for an admin (the action object the UI sends back)', async () => {
        const pool = recordingPool();
        const res = await request(makeApp('admin', pool))
            .post('/api/ai-monitoring/remediate')
            .send({
                confirm: true,
                action: {
                    action: 'Increase autovacuum_naptime',
                    sql: "ALTER SYSTEM SET autovacuum_naptime = '5s'",
                    risk: 'low',
                    automated: true,
                },
            });
        assert.equal(res.status, 200);
        assert.equal(res.body.status, 'success');
        assert.deepEqual(pool.calls, ["ALTER SYSTEM SET autovacuum_naptime = '5s'"]);
    });
});
