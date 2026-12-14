/**
 * tests/sdkAppOwnership.test.ts
 * ─────────────────────────────
 * SDK apps (PulseDB Agent keys included) belong to their creator. Any signed-in
 * user used to be able to update, delete or "regenerate the key" of any app by
 * id, and regenerate-key inserted a twin app owned by the victim and handed its
 * key to the caller. Now another user's app is a 404, and the key is rotated
 * in place.
 *
 * Run: npx tsx --test tests/sdkAppOwnership.test.ts
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';

import sdkRoutes from '../routes/sdkRoutes.js';

const USER_A = { id: 1, role: 'developer' };
const USER_B = { id: 2, role: 'developer' };
const ADMIN = { id: 9, role: 'admin' };

// A small stand-in for sdk_applications that applies the same owner rule as
// the SQL: `$2::int IS NULL OR created_by = $2`.
function fakePool() {
    const apps = [{ id: 10, name: 'a-agent', app_type: 'agent', environment: 'production', status: 'active', config: {}, created_by: 1, api_key_hash: 'old' }];
    const sql: string[] = [];
    const ownerOk = (app: any, owner: any) => owner === null || owner === undefined || String(app.created_by) === String(owner);
    return {
        apps,
        sql,
        query: async (text: string, params: any[] = []) => {
            const t = text.replace(/\s+/g, ' ').trim();
            sql.push(t);
            const app = apps.find((a) => String(a.id) === String(params[0]));
            if (t.startsWith('SELECT a.id')) return { rows: app ? [{ ...app }] : [] };
            if (t.includes('SET api_key_hash')) {
                if (!app || !ownerOk(app, params[1])) return { rows: [] };
                app.api_key_hash = params[2];
                return { rows: [{ ...app }] };
            }
            if (t.startsWith('UPDATE pgmonitoringtool.sdk_applications')) {
                if (!app || !ownerOk(app, params[1])) return { rows: [] };
                if (t.includes('status =')) app.status = params[2];
                return { rows: [{ ...app }] };
            }
            if (t.startsWith('DELETE FROM pgmonitoringtool.sdk_applications')) {
                if (!app || !ownerOk(app, params[1])) return { rows: [] };
                apps.splice(apps.indexOf(app), 1);
                return { rows: [{ id: app.id, name: app.name }] };
            }
            if (t.startsWith('INSERT INTO pgmonitoringtool.sdk_applications')) throw new Error('no app may be inserted here');
            if (t.includes('FROM pgmonitoringtool.sdk_events')) return { rows: [{ total: 0 }] };
            return { rows: [] };
        },
    };
}

function makeApp(user: any, pool: any) {
    const app = express();
    app.use(express.json());
    const auth = (req: any, _res: any, next: any) => { req.user = user; next(); };
    app.use('/api', sdkRoutes(pool, auth, () => (_q: any, _s: any, next: any) => next()));
    return app;
}

describe("another user's SDK app", () => {
    it('PUT is a 404 and changes nothing', async () => {
        const pool = fakePool();
        const res = await request(makeApp(USER_B, pool)).put('/api/sdk/apps/10').send({ status: 'disabled' });
        assert.equal(res.status, 404);
        assert.equal(pool.apps[0].status, 'active');
    });

    it('DELETE is a 404 and the app survives', async () => {
        const pool = fakePool();
        const res = await request(makeApp(USER_B, pool)).delete('/api/sdk/apps/10');
        assert.equal(res.status, 404);
        assert.equal(pool.apps.length, 1);
    });

    it('regenerate-key is a 404, no key is returned and the old key still stands', async () => {
        const pool = fakePool();
        const res = await request(makeApp(USER_B, pool)).post('/api/sdk/apps/10/regenerate-key');
        assert.equal(res.status, 404);
        assert.equal(res.body.apiKey, undefined);
        assert.equal(pool.apps[0].api_key_hash, 'old');
        assert.equal(pool.apps.length, 1);
    });

    it('GET details, events and stats are 404s', async () => {
        const pool = fakePool();
        for (const url of ['/api/sdk/apps/10', '/api/sdk/apps/10/events', '/api/sdk/apps/10/stats']) {
            const res = await request(makeApp(USER_B, pool)).get(url);
            assert.equal(res.status, 404, url);
        }
    });

    it('GET /sdk/apps lists only the caller\'s apps', async () => {
        const pool = fakePool();
        await request(makeApp(USER_B, pool)).get('/api/sdk/apps');
        const list = pool.sql.find((s) => s.includes('FROM pgmonitoringtool.sdk_applications a LEFT JOIN'));
        assert.match(list, /a\.created_by = \$1/);
    });
});

describe('the owner (and an admin)', () => {
    it('the owner can disable their app', async () => {
        const pool = fakePool();
        const res = await request(makeApp(USER_A, pool)).put('/api/sdk/apps/10').send({ status: 'disabled' });
        assert.equal(res.status, 200);
        assert.equal(pool.apps[0].status, 'disabled');
    });

    it('regenerate-key rotates the key on the same row and returns it once', async () => {
        const pool = fakePool();
        const res = await request(makeApp(USER_A, pool)).post('/api/sdk/apps/10/regenerate-key');
        assert.equal(res.status, 200);
        assert.match(res.body.apiKey, /^sk_live_/);
        assert.equal(res.body.app.id, 10);
        assert.notEqual(pool.apps[0].api_key_hash, 'old');
        assert.equal(pool.apps.length, 1);
    });

    it('an admin can delete any app', async () => {
        const pool = fakePool();
        const res = await request(makeApp(ADMIN, pool)).delete('/api/sdk/apps/10');
        assert.equal(res.status, 200);
        assert.equal(pool.apps.length, 0);
    });
});
