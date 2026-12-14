// @ts-nocheck
/**
 * tests/requestLogRedaction.test.ts
 * ─────────────────────────────────
 * The request logger (pino-http) writes every request header. Only
 * authorization and cookie were redacted, so the PulseDB Agent's key
 * (x-sdk-key, sent on every job long-poll), user API keys, ingest and cron
 * secrets went to the logs in plain text, and so did the session cookie the
 * login response sets. With the agent key, anyone reading the logs could claim
 * the agent's jobs, which carry the relayed SQL Server passwords.
 *
 * Run: npx tsx --test tests/requestLogRedaction.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import request from 'supertest';

import { SECRET_HEADERS, createLogger, httpLogger } from '../services/logger.js';

const SECRETS = {
    'x-sdk-key': 'sk_live_agentkey_0123456789abcdef',
    'x-api-key': 'pk_userkey_0123456789abcdef',
    'x-pulsedb-ingest-token': 'ingest-token-0123456789',
    'x-cron-secret': 'cron-secret-0123456789',
    'x-csrf-token': 'csrf-token-0123456789',
    'x-gitlab-token': 'gitlab-token-0123456789',
    'x-hub-signature-256': 'sha256=hubsig0123456789',
    'x-slack-signature': 'v0=slacksig0123456789',
    authorization: 'Bearer jwt-bearer-0123456789',
    cookie: 'pulsedb_token=jwt-cookie-0123456789',
};
const SESSION_JWT = 'eyJhbGciOi.session-cookie-jwt.0123456789';

/** An app logging into an in-memory destination, as the server logs to stdout. */
function appWithLog() {
    const lines = [];
    const app = express();
    app.use(httpLogger(createLogger({ write: (chunk) => lines.push(String(chunk)) })));
    app.post('/api/agent/jobs/claim', (_req, res) => res.json({ jobs: [] }));
    app.post('/api/auth/login', (_req, res) => {
        res.cookie('pulsedb_token', SESSION_JWT, { httpOnly: true });
        res.json({ ok: true });
    });
    return { app, output: () => lines.join('') };
}

test('credential headers never reach the request log', async () => {
    const { app, output } = appWithLog();
    await request(app).post('/api/agent/jobs/claim').set(SECRETS).set('user-agent', 'pulsedb-agent/1.2.3');

    const log = output();
    assert.match(log, /request completed/, 'the request was logged');
    assert.match(log, /pulsedb-agent\/1\.2\.3/, 'ordinary headers are still logged');
    for (const [name, value] of Object.entries(SECRETS)) {
        assert.ok(!log.includes(value), `${name} reached the log`);
    }
    const headers = JSON.parse(log.trim().split('\n').pop()).req.headers;
    for (const name of Object.keys(SECRETS)) assert.equal(headers[name], '[REDACTED]', name);
});

test('the session cookie set by the login response is not logged', async () => {
    const { app, output } = appWithLog();
    const res = await request(app).post('/api/auth/login');
    assert.match(String(res.headers['set-cookie']), /pulsedb_token=/, 'the client still gets the cookie');
    assert.ok(!output().includes(SESSION_JWT));
});

test('every header the backend reads a credential from is on the list', () => {
    for (const name of Object.keys(SECRETS)) assert.ok(SECRET_HEADERS.includes(name), name);
});
