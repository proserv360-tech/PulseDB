/**
 * tests/repoPathConfinement.test.ts
 * ─────────────────────────────────
 * /api/repo used to accept any absolute path, and only confined paths when the
 * caller sent its own `repoRoot`. Paths are now always confined to the
 * server's repository folder, and writing files is admin-only.
 *
 * Runs against a temp folder; nothing outside it is touched.
 * Run: npx tsx --test tests/repoPathConfinement.test.ts
 */
import { describe, it, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';

import repoRoutes, { __setRepositoryRootForTests } from '../routes/repoRoutes.js';

let root: string;
let outside: string;
let restoreRoot: () => void;

before(() => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'pulsedb-repo-'));
    root = path.join(base, 'repositories');
    outside = path.join(base, 'outside');
    fs.mkdirSync(root);
    fs.mkdirSync(outside);
    fs.writeFileSync(path.join(root, 'inside.txt'), 'inside');
    fs.writeFileSync(path.join(outside, 'secret.txt'), 'secret');
    restoreRoot = __setRepositoryRootForTests(root);
});

after(() => {
    restoreRoot();
    fs.rmSync(path.dirname(root), { recursive: true, force: true });
});

function makeApp(role: string) {
    const app = express();
    app.use(express.json());
    app.use('/api/repo', (req: any, _res: any, next: any) => { req.user = { id: 1, role }; next(); }, repoRoutes);
    return app;
}

describe('/api/repo path confinement', () => {
    it('reads a file inside the root by relative path', async () => {
        const res = await request(makeApp('developer')).post('/api/repo/read-file').send({ path: 'inside.txt' });
        assert.equal(res.status, 200);
        assert.equal(res.body.data.content, 'inside');
    });

    it('rejects an absolute path outside the root with 403', async () => {
        const res = await request(makeApp('admin'))
            .post('/api/repo/read-file')
            .send({ path: path.join(outside, 'secret.txt') });
        assert.equal(res.status, 403);
    });

    it('rejects a relative path that climbs out of the root with 403', async () => {
        const res = await request(makeApp('admin')).post('/api/repo/read-file').send({ path: '../outside/secret.txt' });
        assert.equal(res.status, 403);
    });

    it('ignores a body repoRoot of "/" (or any other root the caller picks)', async () => {
        const res = await request(makeApp('admin'))
            .post('/api/repo/read-file')
            .send({ path: path.join(outside, 'secret.txt'), repoRoot: path.parse(outside).root });
        assert.equal(res.status, 403);
    });

    it('refuses writes outside the root, and the target is not created', async () => {
        const target = path.join(outside, 'planted.js');
        const res = await request(makeApp('admin'))
            .post('/api/repo/write-file')
            .send({ path: target, content: 'x', repoRoot: outside });
        assert.equal(res.status, 403);
        assert.equal(fs.existsSync(target), false);
    });

    it('refuses deleting outside the root', async () => {
        const res = await request(makeApp('admin'))
            .post('/api/repo/delete-file')
            .send({ path: path.join(outside, 'secret.txt') });
        assert.equal(res.status, 403);
        assert.equal(fs.existsSync(path.join(outside, 'secret.txt')), true);
    });
});

describe('/api/repo write routes are admin-only', () => {
    for (const route of ['write-file', 'create-file', 'delete-file']) {
        it(`${route}: a non-admin gets 403`, async () => {
            const res = await request(makeApp('developer'))
                .post(`/api/repo/${route}`)
                .send({ path: 'inside.txt', content: 'changed' });
            assert.equal(res.status, 403);
        });
    }

    it('an admin can still write inside the root', async () => {
        const res = await request(makeApp('admin'))
            .post('/api/repo/write-file')
            .send({ path: 'sub/new.txt', content: 'hello' });
        assert.equal(res.status, 200);
        assert.equal(fs.readFileSync(path.join(root, 'sub', 'new.txt'), 'utf8'), 'hello');
    });
});
