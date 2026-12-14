/**
 * tests/ingestAuth.test.ts
 * ────────────────────────
 * Ingest endpoints that accepted writes they should not have:
 *
 *   - POST /api/otel/v1/metrics had no authentication at all.
 *   - POST /api/v1/gitlab/webhook and /api/v1/github/webhook accepted any
 *     delivery when their secret was not configured (fail open).
 *   - POST /api/otlp/v1/traces wrote every SDK key's spans into workspace 1.
 *
 * Run: npx tsx --test tests/ingestAuth.test.ts
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import express from 'express';
import request from 'supertest';

import otelRoutes from '../routes/otelRoutes.js';
import observabilityIngestRoutes from '../routes/observabilityIngestRoutes.js';
import otlpTraceRoutes from '../routes/otlpTraceRoutes.js';
import { requireRole } from '../middleware/authenticate.js';

function recordingPool() {
    const calls: Array<{ sql: string; params: any[] }> = [];
    return { calls, query: async (sql: string, params: any[] = []) => { calls.push({ sql, params }); return { rows: [], rowCount: 0 }; } };
}
const reject401 = (_req: any, res: any) => res.status(401).json({ error: 'Unauthorized' });
const allow = (req: any, _res: any, next: any) => { req.user = { id: 1, role: 'developer' }; next(); };

describe('POST /api/otel/v1/metrics', () => {
    const body = { resourceMetrics: [{ scopeMetrics: [{ metrics: [{ name: 'm', gauge: { dataPoints: [{ asDouble: 1 }] } }] }] }] };

    it('rejects an unauthenticated POST with 401 and stores nothing', async () => {
        const pool = recordingPool();
        const app = express();
        app.use(express.json());
        app.use('/api', otelRoutes(pool, reject401, requireRole));
        const res = await request(app).post('/api/otel/v1/metrics').send(body);
        assert.equal(res.status, 401);
        assert.equal(pool.calls.length, 0);
    });

    it('accepts an authenticated POST (an API key passes authenticate)', async () => {
        const pool = recordingPool();
        const app = express();
        app.use(express.json());
        app.use('/api', otelRoutes(pool, allow, requireRole));
        const res = await request(app).post('/api/otel/v1/metrics').send(body);
        assert.equal(res.status, 202);
    });
});

describe('deploy webhooks fail closed', () => {
    const saved: Record<string, string | undefined> = {};
    before(() => {
        for (const k of ['GITLAB_WEBHOOK_TOKEN', 'GITHUB_WEBHOOK_SECRET']) {
            saved[k] = process.env[k];
            delete process.env[k];
        }
    });
    after(() => {
        for (const [k, v] of Object.entries(saved)) {
            if (v === undefined) delete process.env[k];
            else process.env[k] = v;
        }
    });

    const makeApp = (pool: any) => {
        const app = express();
        app.use(observabilityIngestRoutes(pool, allow));
        return app;
    };
    const marker = JSON.stringify({ object_kind: 'deployment', ref: 'main' });

    it('both return 503 when no secret is configured, and nothing is stored', async () => {
        const pool = recordingPool();
        const gl = await request(makeApp(pool)).post('/api/v1/gitlab/webhook').set('content-type', 'application/json').send(marker);
        assert.equal(gl.status, 503);
        const gh = await request(makeApp(pool)).post('/api/v1/github/webhook').set('content-type', 'application/json').send(marker);
        assert.equal(gh.status, 503);
        assert.equal(pool.calls.length, 0);
    });

    it('GitLab: a wrong token is 401, the right one is accepted', async () => {
        process.env.GITLAB_WEBHOOK_TOKEN = 'gl-secret';
        try {
            const pool = recordingPool();
            const bad = await request(makeApp(pool)).post('/api/v1/gitlab/webhook')
                .set('content-type', 'application/json').set('x-gitlab-token', 'nope').send(marker);
            assert.equal(bad.status, 401);
            const good = await request(makeApp(pool)).post('/api/v1/gitlab/webhook')
                .set('content-type', 'application/json').set('x-gitlab-token', 'gl-secret').send(marker);
            assert.equal(good.status, 202);
            assert.equal(pool.calls.length, 1);
        } finally {
            delete process.env.GITLAB_WEBHOOK_TOKEN;
        }
    });

    it('GitHub: a wrong signature is 401, a correct HMAC of the raw body is accepted', async () => {
        process.env.GITHUB_WEBHOOK_SECRET = 'gh-secret';
        try {
            const pool = recordingPool();
            const bad = await request(makeApp(pool)).post('/api/v1/github/webhook')
                .set('content-type', 'application/json').set('x-hub-signature-256', 'sha256=00').send(marker);
            assert.equal(bad.status, 401);
            const sig = 'sha256=' + createHmac('sha256', 'gh-secret').update(marker).digest('hex');
            const good = await request(makeApp(pool)).post('/api/v1/github/webhook')
                .set('content-type', 'application/json').set('x-hub-signature-256', sig).send(marker);
            assert.equal(good.status, 202);
            assert.equal(pool.calls.length, 1);
        } finally {
            delete process.env.GITHUB_WEBHOOK_SECRET;
        }
    });
});

describe('POST /api/otlp/v1/traces with an SDK key', () => {
    let savedRedis: string | undefined;
    before(() => { savedRedis = process.env.REDIS_URL; delete process.env.REDIS_URL; });
    after(() => { if (savedRedis !== undefined) process.env.REDIS_URL = savedRedis; });

    // The SDK app was created by user 7. `memberOf` is user 7's workspaces
    // (oldest first); `workspaces` the deployment's ({ n, first_id, default_id });
    // `role` user 7's role; `config` the app's config; `missingTables` makes the
    // workspace tables 42P01, as on a single-tenant install.
    function sdkPool(
        memberOf: number | number[] | null,
        { workspaces = { n: 2, first_id: 1, default_id: 1 }, role = 'developer', config = {}, missingTables = false }: any = {},
    ) {
        const calls: Array<{ sql: string; params: any[] }> = [];
        const ids = memberOf === null ? [] : [memberOf].flat();
        return {
            calls,
            query: async (text: string, params: any[] = []) => {
                const sql = text.replace(/\s+/g, ' ').trim();
                calls.push({ sql, params });
                if (sql.startsWith('UPDATE pgmonitoringtool.sdk_applications')) return { rows: [{ id: 4, created_by: 7, config }] };
                if (missingTables && /pgmonitoringtool\.workspace(s|_members)\b/.test(sql)) {
                    throw Object.assign(new Error('relation does not exist'), { code: '42P01' });
                }
                if (sql.includes('FROM pgmonitoringtool.workspace_members')) {
                    return { rows: params[0] === 7 ? ids.map((workspace_id) => ({ workspace_id })) : [] };
                }
                if (sql.includes('FROM pgmonitoringtool.workspaces')) return { rows: [workspaces] };
                if (sql.startsWith('SELECT role FROM pgmonitoringtool.users')) return { rows: [{ role }] };
                if (sql.includes('otlp_trace_settings')) {
                    // Sample nothing, so the request ends without writing spans.
                    return { rows: [{ org_id: params[0], sampling_rate: 0, max_spans_per_trace: 100 }] };
                }
                return { rows: [] };
            },
        };
    }
    const makeApp = (pool: any) => {
        const app = express();
        app.use(express.json());
        app.use('/api', otlpTraceRoutes(pool, allow));
        return app;
    };
    const oneSpan = {
        resourceSpans: [{
            resource: { attributes: { 'service.name': 'svc' } },
            scopeSpans: [{ spans: [{
                traceId: '0af7651916cd43dd8448eb211c80319c',
                spanId: 'b7ad6b7169203331',
                name: 'op',
                startTimeUnixNano: '1700000000000000000',
                endTimeUnixNano: '1700000000100000000',
            }] }],
        }],
    };

    const post = (pool: any) => request(makeApp(pool)).post('/api/otlp/v1/traces').set('x-sdk-key', 'sk_live_x').send(oneSpan);
    const workspaceUsed = (pool: any) => pool.calls.find((c: any) => c.sql.includes('otlp_trace_settings'))?.params[0];

    it('spans go to the workspace recorded when the app was created', async () => {
        const pool = sdkPool([2, 3], { config: { workspaceId: 3 } });
        assert.equal((await post(pool)).status, 200);
        assert.equal(workspaceUsed(pool), 3);
        assert.equal(pool.calls.some((c) => c.sql.includes('workspace_members')), false, 'no guessing from memberships');
    });

    it("an older app: spans go to its creator's only workspace, not workspace 1", async () => {
        const pool = sdkPool(3);
        assert.equal((await post(pool)).status, 200);
        const lookup = pool.calls.find((c) => c.sql.includes('FROM pgmonitoringtool.workspace_members'))!;
        assert.deepEqual(lookup.params, [7]);
        assert.equal(workspaceUsed(pool), 3);
    });

    it('an older app whose creator is in several workspaces is refused, not sent to the earliest', async () => {
        const pool = sdkPool([2, 3]);
        const res = await post(pool);
        assert.equal(res.status, 409);
        assert.match(res.body.error, /^workspace_ambiguous/);
        assert.equal(workspaceUsed(pool), undefined, 'nothing stored');
    });

    it('a creator in no workspace (a password sign-in): the only workspace there is', async () => {
        const pool = sdkPool(null, { workspaces: { n: 1, first_id: 1, default_id: 1 } });
        assert.equal((await post(pool)).status, 200);
        assert.equal(workspaceUsed(pool), 1);
    });

    it('a creator in no workspace among several: the default one for a platform admin, refused otherwise', async () => {
        const admin = sdkPool(null, { workspaces: { n: 3, first_id: 1, default_id: 1 }, role: 'admin' });
        assert.equal((await post(admin)).status, 200);
        assert.equal(workspaceUsed(admin), 1);

        const user = sdkPool(null, { workspaces: { n: 3, first_id: 1, default_id: 1 } });
        const res = await post(user);
        assert.equal(res.status, 401);
        assert.equal(res.body.error, 'workspace unresolved');
        assert.equal(workspaceUsed(user), undefined);
    });

    it('no workspace tables (single-tenant install): workspace 1, as resolveWorkspace falls back, not a 500', async () => {
        const pool = sdkPool(null, { missingTables: true });
        assert.equal((await post(pool)).status, 200);
        assert.equal(workspaceUsed(pool), 1);
    });
});
