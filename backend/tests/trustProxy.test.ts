/**
 * tests/trustProxy.test.ts
 * ────────────────────────
 * Express's 'trust proxy' setting decides req.ip, which the login rate
 * limiter, the IP allow-list and session/audit records key on. It was never
 * set, so behind Vercel's proxy every user had the proxy's address and shared
 * one login-failure bucket. resolveTrustProxy() picks the value: TRUST_PROXY
 * when set, 1 on Vercel, otherwise false.
 *
 * Run: npx tsx --test tests/trustProxy.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseTrustProxy, resolveTrustProxy } from '../core/trustProxy.js';

// ── parsing ──────────────────────────────────────────────────────────────────

test('no TRUST_PROXY: 1 on Vercel, false elsewhere', () => {
    assert.equal(resolveTrustProxy({ VERCEL: '1' }), 1);
    assert.equal(resolveTrustProxy({}), false);
    assert.equal(resolveTrustProxy({ VERCEL: '0' }), false);
    assert.equal(resolveTrustProxy({ TRUST_PROXY: '   ' }), false);
    assert.equal(resolveTrustProxy({ TRUST_PROXY: '', VERCEL: '1' }), 1);
});

test('TRUST_PROXY wins over the Vercel default', () => {
    assert.equal(resolveTrustProxy({ TRUST_PROXY: 'false', VERCEL: '1' }), false);
    assert.equal(resolveTrustProxy({ TRUST_PROXY: '2', VERCEL: '1' }), 2);
    assert.equal(resolveTrustProxy({ TRUST_PROXY: 'true' }), true);
});

test('parseTrustProxy accepts booleans, hop counts and address lists', () => {
    assert.equal(parseTrustProxy('true'), true);
    assert.equal(parseTrustProxy('TRUE'), true);
    assert.equal(parseTrustProxy('false'), false);
    assert.equal(parseTrustProxy(' 0 '), 0);
    assert.equal(parseTrustProxy('1'), 1);
    assert.equal(parseTrustProxy('3'), 3);
    assert.deepEqual(parseTrustProxy('loopback'), ['loopback']);
    assert.deepEqual(
        parseTrustProxy('loopback, 10.0.0.0/8 ,, 192.168.1.5'),
        ['loopback', '10.0.0.0/8', '192.168.1.5'],
    );
});

test('every parsed value is accepted by Express; a bad address throws', () => {
    const app = express();
    for (const raw of ['true', 'false', '1', 'loopback, 10.0.0.0/8', 'uniquelocal,linklocal']) {
        assert.doesNotThrow(() => app.set('trust proxy', parseTrustProxy(raw)), raw);
    }
    assert.throws(() => app.set('trust proxy', parseTrustProxy('not-an-ip')));
});

// ── effect on req.ip ─────────────────────────────────────────────────────────

/** Start an app with the given trust value and ask it for req.ip. */
async function ipSeenBy(trust, forwardedFor) {
    const app = express();
    app.set('trust proxy', trust);
    app.get('/ip', (req, res) => res.json({ ip: req.ip }));
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
        const { port } = server.address();
        return await new Promise((resolve, reject) => {
            const headers = forwardedFor ? { 'x-forwarded-for': forwardedFor } : {};
            const req = http.get({ host: '127.0.0.1', port, path: '/ip', headers }, (res) => {
                let body = '';
                res.on('data', (c) => { body += c; });
                res.on('end', () => resolve(JSON.parse(body).ip.replace(/^::ffff:/, '')));
            });
            req.on('error', reject);
        });
    } finally {
        await new Promise((resolve) => server.close(resolve));
    }
}

test('trust false: a client-supplied X-Forwarded-For cannot spoof req.ip', async () => {
    assert.equal(await ipSeenBy(resolveTrustProxy({}), '203.0.113.9'), '127.0.0.1');
});

test('trust 1 (Vercel default): req.ip is the last X-Forwarded-For hop', async () => {
    const trust = resolveTrustProxy({ VERCEL: '1' });
    assert.equal(await ipSeenBy(trust, '203.0.113.9'), '203.0.113.9');
    // A client that sends its own X-Forwarded-For gets the proxy's real entry
    // appended after it; only that last entry is used.
    assert.equal(await ipSeenBy(trust, '6.6.6.6, 203.0.113.9'), '203.0.113.9');
});

test('trust list: only the listed proxy is trusted', async () => {
    const trust = resolveTrustProxy({ TRUST_PROXY: 'loopback' });
    assert.equal(await ipSeenBy(trust, '6.6.6.6, 203.0.113.9'), '203.0.113.9');
    const other = resolveTrustProxy({ TRUST_PROXY: '10.0.0.0/8' });
    assert.equal(await ipSeenBy(other, '203.0.113.9'), '127.0.0.1');
});

// ── what .env.example recommends ─────────────────────────────────────────────
// A self-hosted server listens on all interfaces, so a client can often reach
// it without the proxy. With the proxy's address configured, such a client
// cannot pick its own req.ip; with a hop count it can.

test('.env.example: the proxy address form, because a hop count also trusts a direct client', async () => {
    // A client connecting straight to the app port (here from 127.0.0.1) with a forged header.
    const forged = '10.0.0.42';
    assert.equal(await ipSeenBy(resolveTrustProxy({ TRUST_PROXY: '10.0.0.5' }), forged), '127.0.0.1');
    assert.equal(await ipSeenBy(resolveTrustProxy({ TRUST_PROXY: '1' }), forged), forged);

    const env = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '.env.example'), 'utf8');
    const block = env.slice(env.indexOf('# ── Client IP behind a proxy'), env.indexOf('TRUST_PROXY='));
    assert.match(block, /Set it to your proxy's address, not a hop count/);
    assert.match(block, /A hop count \("1"\) or "true" believes it from whoever connects/);
    assert.match(block, /firewall PORT, or with Docker\s+# publish it on 127\.0\.0\.1 only/);
});

// ── server wiring ────────────────────────────────────────────────────────────
// server.ts starts timers and connects on import, so check its source instead.

test('server.ts applies the setting and lets the CSRF header through CORS', () => {
    const src = fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'server.ts'), 'utf8');
    assert.match(src, /app\.set\('trust proxy', resolveTrustProxy\(\)\)/);
    // The CSRF middleware reads X-CSRF-Token and the frontend sends it, so a
    // cross-origin preflight must allow it.
    const allowed = src.match(/allowedHeaders:\s*\[([^\]]*)\]/);
    assert.ok(allowed, 'allowedHeaders not found');
    assert.match(allowed[1], /'X-CSRF-Token'/);
});
