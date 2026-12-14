// @ts-nocheck
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { SYSTEM_ACCESS, userOwnsConnection } from '../core/connectionPools.js';

const here = path.dirname(fileURLToPath(import.meta.url));

test('a connection resolves only for the user who owns it', () => {
    const conn = { id: 7, userId: 42 };
    assert.equal(userOwnsConnection(conn, 42), true);
    assert.equal(userOwnsConnection(conn, '42'), true, 'ids from JWTs and URLs may be strings');
    assert.equal(userOwnsConnection(conn, 43), false, "another user's connection");
    for (const missing of [null, undefined, '']) {
        assert.equal(userOwnsConnection(conn, missing), false, 'no user means no access');
    }
    assert.equal(userOwnsConnection(conn, SYSTEM_ACCESS), true, 'background jobs opt in explicitly');
    assert.equal(userOwnsConnection({ id: 8, userId: null }, 42), false);
});

// Regression guard for the cross-user access bug: every connection lookup in
// request code must say who is asking (req.user.id, or SYSTEM_ACCESS in a
// background job). A one-argument call is how the hole opened before.
test('no route or service looks up a connection without a user', () => {
    // These receive a lookup function that is already bound to a user or to
    // SYSTEM_ACCESS by their caller, so one argument is right there.
    const BOUND = new Set(['services/schemaDiffService.ts', 'services/waitEventSampler.ts']);
    const files = [];
    const walk = (dir) => {
        for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
            const p = path.join(dir, e.name);
            if (e.isDirectory()) walk(p);
            else if (p.endsWith('.ts')) files.push(p);
        }
    };
    for (const d of ['routes', 'services', 'core', 'middleware']) walk(path.join(here, '..', d));

    const call = /\b(getPool|getMongoClient|resolveConnection)\(\s*[^,()'"`]*(\([^()]*\))?[^,()'"`]*\)/g;
    const offenders = [];
    for (const file of files) {
        const rel = path.relative(path.join(here, '..'), file).split(path.sep).join('/');
        if (BOUND.has(rel)) continue;
        fs.readFileSync(file, 'utf8')
            .split('\n')
            .forEach((line, i) => {
                if (/^\s*(\/\/|\*)/.test(line)) return;
                for (const m of line.matchAll(call)) {
                    if (/\(\s*\)$/.test(m[0])) continue; // e.g. "getMongoClient()" in a message
                    offenders.push(`${rel}:${i + 1}: ${m[0]}`);
                }
            });
    }
    assert.deepEqual(offenders, [], 'pass req.user.id (or SYSTEM_ACCESS in background work)');
});
