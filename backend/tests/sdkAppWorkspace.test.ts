/**
 * tests/sdkAppWorkspace.test.ts
 * ─────────────────────────────
 * An SDK app's spans went to its creator's earliest workspace membership,
 * worked out again on every batch, so a creator in several workspaces sent one
 * tenant's traces to another, and the destination moved whenever their
 * memberships did. The app's workspace is now recorded when it is created
 * (config.workspaceId), the way resolveWorkspace resolves the creator's, and
 * clients can neither set nor change it.
 *
 * The span side (POST /api/otlp/v1/traces) is in tests/ingestAuth.test.ts.
 *
 * Run: npx tsx --test tests/sdkAppWorkspace.test.ts
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';

import sdkRoutes from '../routes/sdkRoutes.js';

// user id -> workspace ids, oldest membership first
const MEMBERS: Record<number, number[]> = { 1: [4], 2: [4, 5], 3: [] };
const WORKSPACES = [4, 5, 6];

function fakePool({ missingTables = false } = {}) {
    const inserted: any[] = [];
    const sql: string[] = [];
    return {
        inserted,
        sql,
        query: async (text: string, params: any[] = []) => {
            const t = text.replace(/\s+/g, ' ').trim();
            sql.push(t);
            if (missingTables && /pgmonitoringtool\.workspace(s|_members)\b/.test(t)) {
                throw Object.assign(new Error('relation does not exist'), { code: '42P01' });
            }
            if (t.startsWith('SELECT workspace_id FROM pgmonitoringtool.workspace_members')) {
                return { rows: (MEMBERS[params[0]] || []).map((workspace_id) => ({ workspace_id })) };
            }
            if (t.startsWith('SELECT id FROM pgmonitoringtool.workspaces WHERE id')) {
                return { rows: WORKSPACES.includes(Number(params[0])) ? [{ id: params[0] }] : [] };
            }
            if (t.includes('FROM pgmonitoringtool.workspaces')) {
                return { rows: [{ n: WORKSPACES.length, first_id: 4, default_id: 4 }] };
            }
            if (t.startsWith('SELECT role FROM pgmonitoringtool.users')) return { rows: [{ role: 'developer' }] };
            if (t.startsWith('INSERT INTO pgmonitoringtool.sdk_applications')) {
                const record = { id: 20 + inserted.length, name: params[0], config: JSON.parse(params[6]), created_by: params[7] };
                inserted.push(record);
                return { rows: [record] };
            }
            if (t.startsWith('UPDATE pgmonitoringtool.sdk_applications')) return { rows: [{ id: 20, created_by: 1 }] };
            return { rows: [] };
        },
    };
}

function makeApp(user: any, pool: any) {
    const app = express();
    app.use(express.json());
    const auth = (req: any, _res: any, next: any) => {
        req.user = user;
        next();
    };
    app.use('/api', sdkRoutes(pool, auth, () => (_q: any, _s: any, next: any) => next()));
    return app;
}

const create = (user: any, pool: any, headers: Record<string, string> = {}, config: any = { sdkVersion: '2.1' }) =>
    request(makeApp(user, pool))
        .post('/api/sdk/apps')
        .set(headers)
        .send({ name: 'checkout', appType: 'nodejs', environment: 'production', config });

describe('POST /api/sdk/apps records the workspace', () => {
    it("a creator's own workspace is recorded, and a workspaceId in the body is ignored", async () => {
        const pool = fakePool();
        const res = await create({ id: 1, role: 'developer' }, pool, {}, { sdkVersion: '2.1', workspaceId: 6 });
        assert.equal(res.status, 201);
        assert.deepEqual(pool.inserted[0].config, { sdkVersion: '2.1', workspaceId: 4 });
    });

    it('a creator in several workspaces gets the one resolveWorkspace would use, or the one they name', async () => {
        const pool = fakePool();
        await create({ id: 2, role: 'developer' }, pool);
        assert.equal(pool.inserted[0].config.workspaceId, 4, 'first membership, as without a header');
        await create({ id: 2, role: 'developer' }, pool, { 'x-workspace-id': '5' });
        assert.equal(pool.inserted[1].config.workspaceId, 5);
    });

    it('naming a workspace the creator does not belong to is a 403 and creates nothing', async () => {
        const pool = fakePool();
        const res = await create({ id: 1, role: 'developer' }, pool, { 'x-workspace-id': '6' });
        assert.equal(res.status, 403);
        assert.equal(pool.inserted.length, 0);
    });

    it('a platform admin may name any existing workspace', async () => {
        const pool = fakePool();
        assert.equal((await create({ id: 3, role: 'admin' }, pool, { 'x-workspace-id': '6' })).status, 201);
        assert.equal(pool.inserted[0].config.workspaceId, 6);
        assert.equal((await create({ id: 3, role: 'admin' }, pool, { 'x-workspace-id': '99' })).status, 403);
    });

    it('without workspace tables the app is created with no workspace (spans then go to workspace 1)', async () => {
        const pool = fakePool({ missingTables: true });
        const res = await create({ id: 1, role: 'developer' }, pool);
        assert.equal(res.status, 201);
        assert.deepEqual(pool.inserted[0].config, { sdkVersion: '2.1' });
    });
});

describe('PUT /api/sdk/apps/:id keeps the workspace', () => {
    it("a new config replaces the client's keys but keeps the stored workspaceId and drops a sent one", async () => {
        const pool = fakePool();
        const res = await request(makeApp({ id: 1, role: 'developer' }, pool))
            .put('/api/sdk/apps/20')
            .send({ config: { sdkVersion: '3.0', workspaceId: 6 } });
        assert.equal(res.status, 200);
        const update = pool.sql.find((s) => s.startsWith('UPDATE pgmonitoringtool.sdk_applications'))!;
        assert.match(update, /config = \(\$\d+::jsonb - 'workspaceId'\) \|\| CASE WHEN config \? 'workspaceId'/);
    });
});
