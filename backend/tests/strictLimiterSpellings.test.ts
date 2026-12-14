// @ts-nocheck
/**
 * tests/strictLimiterSpellings.test.ts
 * ────────────────────────────────────
 * The login limiter (strictRateLimiter) keyed on ip + req.path. Express
 * matches routes case-insensitively and ignores a trailing slash, so
 * /api/auth/Login, /api/auth/LOGIN, /api/auth/login/ ... all reach the login
 * handler, and each spelling had its own 10-attempt budget: about 8,000
 * spellings, so unlimited password guessing from one address. The key is now
 * the route the request reached.
 *
 * Run: npx tsx --test tests/strictLimiterSpellings.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';

import { strictRateLimiter } from '../middleware/httpSecurity.js';

function makeApp() {
    const app = express();
    // Each test picks its own client address, so the shared in-memory buckets
    // of one test do not leak into another.
    app.set('trust proxy', true);
    let checks = 0;
    app.post('/api/auth/login', strictRateLimiter(15 * 60_000, 10), (_req, res) => {
        checks++;
        res.status(401).json({ error: 'Invalid credentials' });
    });
    app.post('/api/auth/forgot-password', strictRateLimiter(15 * 60_000, 5), (_req, res) => res.json({ ok: true }));
    return { app, checks: () => checks };
}

const post = (app, path, ip) =>
    request(app)
        .post(path)
        .set('x-forwarded-for', ip)
        .send({ username: 'admin', password: 'guess' })
        .then((r) => r.status);

test('once the budget is spent, no spelling of the login path gets another attempt', async () => {
    const { app, checks } = makeApp();
    const ip = '203.0.113.10';
    for (let i = 0; i < 10; i++) assert.equal(await post(app, '/api/auth/login', ip), 401);
    for (const path of ['/api/auth/login', '/api/auth/Login', '/api/auth/LOGIN', '/api/auth/login/', '/API/Auth/lOgIn/']) {
        assert.equal(await post(app, path, ip), 429, path);
    }
    assert.equal(checks(), 10, 'password checks that reached the handler');
});

test('attempts spread over spellings count toward the same budget', async () => {
    const { app, checks } = makeApp();
    const ip = '203.0.113.11';
    const spellings = ['/api/auth/login', '/api/auth/Login', '/api/auth/LOGIN', '/api/auth/login/', '/api/auth/lOgIn/'];
    for (let i = 0; i < 10; i++) assert.equal(await post(app, spellings[i % spellings.length], ip), 401);
    assert.equal(await post(app, '/api/AUTH/login', ip), 429);
    assert.equal(checks(), 10);
});

test('other endpoints and other clients keep their own budgets', async () => {
    const { app } = makeApp();
    for (let i = 0; i < 10; i++) await post(app, '/api/auth/login', '203.0.113.12');
    assert.equal(await post(app, '/api/auth/login', '203.0.113.12'), 429);
    assert.equal(await post(app, '/api/auth/forgot-password', '203.0.113.12'), 200, 'separate endpoint budget');
    assert.equal(await post(app, '/api/auth/login', '203.0.113.13'), 401, 'another client');
});
