// @ts-nocheck
/**
 * tests/ipLiteralSpellings.test.ts
 * ────────────────────────────────
 * IP literals are judged by the address they reach, not by how they are
 * written. The address checks matched on text, so IPv6 spellings of private
 * and metadata addresses got through all of them:
 *
 *   - synthetic checks (services/ssrfGuard.ts): http://[::ffff:169.254.169.254]/
 *     reaches the guard as [::ffff:a9fe:a9fe] (WHATWG URL rewrites it) and was
 *     allowed, metadata included;
 *   - the agent routing (services/agentRelay.ts): only '::1' was local, so
 *     '::ffff:a00:5' (10.0.0.5) was dialed from the cloud server;
 *   - database connections: the route guard missed the same spellings, and
 *     nothing checked the address again when the server dialed it.
 *
 * Run: npx tsx --test tests/ipLiteralSpellings.test.ts
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// connectionPools pulls in the admin pool and the relay's encryption; nothing
// connects (the one query that runs is stubbed below).
if (!process.env.ENCRYPTION_KEY) {
    process.env.ENCRYPTION_KEY = 'test-key-' + Buffer.from('z'.repeat(40)).toString('base64');
}
if (process.env.JWT_SECRET && process.env.JWT_SECRET === process.env.ENCRYPTION_KEY) {
    process.env.JWT_SECRET += '-distinct';
}
if (!process.env.DATABASE_URL) process.env.DATABASE_URL = 'postgres://test:test@127.0.0.1:1/test';

const { assertAllowedHost, isMetadataAddress, isPrivateAddress, parseCheckTarget, parseIp } = await import(
    '../services/ssrfGuard.js'
);
const { SyntheticMonitor } = await import('../services/syntheticMonitor.js');
const { isLocalOnlyHost, needsAgent } = await import('../services/agentRelay.js');
const { assertDialAllowed, openAdapter, resolvePoolConfig } = await import('../core/connectionPools.js');
const { pool } = await import('../core/adminPool.js');

// The only admin-database query on these paths is the agent lookup: no agents.
const originalQuery = pool.query;
pool.query = async (text) => {
    if (/FROM pgmonitoringtool\.sdk_applications/.test(text)) return { rows: [] };
    throw new Error(`ipLiteralSpellings test: unexpected SQL: ${text}`);
};
const savedEnv = { ...process.env };
after(() => {
    pool.query = originalQuery;
    process.env = savedEnv;
});
beforeEach(() => {
    delete process.env.VERCEL;
    delete process.env.PULSEDB_ROUTE_VIA_AGENT;
    delete process.env.PULSEDB_ALLOW_PRIVATE_NETWORKS;
});

// Loopback, unspecified and private addresses, written the ways that got through.
const PRIVATE_SPELLINGS = [
    '::',
    '0:0:0:0:0:0:0:1',
    '0000:0000:0000:0000:0000:0000:0000:0001',
    '::0:1',
    '::ffff:7f00:1', // 127.0.0.1
    '::ffff:127.0.0.1',
    '::ffff:a00:5', // 10.0.0.5
    '[::ffff:a00:5]',
    '::ffff:c0a8:10a', // 192.168.1.10
    '0:0:0:0:0:ffff:ac14:5', // 172.20.0.5
    '::10.0.0.5', // IPv4-compatible
    '::ffff:0:a00:5', // IPv4-translated
    '64:ff9b::a00:5', // NAT64
    '2002:a00:5::', // 6to4
    'fe80::1%eth0',
    'FD12:3456::1',
];

// 169.254.169.254 and the other metadata addresses, however written.
const METADATA_SPELLINGS = [
    '::ffff:a9fe:a9fe',
    '::ffff:169.254.169.254',
    '[::ffff:a9fe:a9fe]',
    '0:0:0:0:0:ffff:a9fe:a9fe',
    '64:ff9b::a9fe:a9fe',
    '2002:a9fe:a9fe::',
    'FD00:EC2:0:0:0:0:0:254',
    '100.100.100.200',
    'metadata.google.internal.',
];

const PUBLIC = ['8.8.8.8', '2606:4700::1111', '::ffff:808:808', '64:ff9b::808:808', '2002:808:808::'];

const refused = (host, opts) =>
    assertAllowedHost(host, opts).then(
        () => null,
        (e) => (assert.equal(e.status, 400), e.message),
    );

test('parseIp: IPv6 forms that carry an IPv4 address come back as it', () => {
    assert.deepEqual(parseIp('::ffff:a9fe:a9fe'), { v: 4, o: [169, 254, 169, 254] });
    assert.deepEqual(parseIp('[::ffff:10.0.0.5]'), { v: 4, o: [10, 0, 0, 5] });
    assert.deepEqual(parseIp('0:0:0:0:0:0:0:1'), parseIp('::1'));
    assert.deepEqual(parseIp('2606:4700::1111'), { v: 6, g: [0x2606, 0x4700, 0, 0, 0, 0, 0, 0x1111] });
    for (const notIp of ['db.example.com', '127.1', 'MYPC', '', null]) assert.equal(parseIp(notIp), null, String(notIp));
});

test('synthetic checks: every spelling of a private address is refused on the cloud deployment', async () => {
    for (const h of PRIVATE_SPELLINGS) {
        assert.equal(isPrivateAddress(h), true, h);
        assert.match(await refused(h, { allowPrivate: false }), /Private and local/, h);
        assert.equal(await refused(h, { allowPrivate: true }), null, `${h} is allowed self-hosted`);
    }
});

test('synthetic checks: every spelling of a metadata address is refused, even with private networks allowed', async () => {
    for (const h of METADATA_SPELLINGS) {
        assert.equal(isMetadataAddress(h), true, h);
        assert.match(await refused(h, { allowPrivate: true }), /metadata/i, h);
        assert.match(await refused(h, { allowPrivate: false }), /metadata/i, h);
    }
});

test('public addresses stay public, also when written as IPv6', async () => {
    for (const h of PUBLIC) {
        assert.equal(isPrivateAddress(h), false, h);
        assert.equal(isMetadataAddress(h), false, h);
        assert.equal(await refused(h, { allowPrivate: false }), null, h);
    }
});

test('the dotted IPv4-mapped metadata URL is refused after URL parsing turns it into hex', async () => {
    const t = parseCheckTarget('http', 'http://[::ffff:169.254.169.254]/latest/meta-data/iam/security-credentials/');
    assert.equal(t.host, '[::ffff:a9fe:a9fe]');
    for (const allowPrivate of [false, true]) assert.match(await refused(t.host, { allowPrivate }), /metadata/i);

    // And a saved check aimed there never sends a request.
    const realFetch = globalThis.fetch;
    let fetched = false;
    globalThis.fetch = async () => ((fetched = true), { status: 200, text: async () => 'role-credentials' });
    try {
        const r = await new SyntheticMonitor(null).runCheck({ id: 3, kind: 'http', target: t.url });
        assert.equal(r.ok, false);
        assert.match(r.error, /metadata/i);
        assert.equal(fetched, false);
    } finally {
        globalThis.fetch = realFetch;
    }
});

test('agent routing: any private spelling is a local-only host, so the cloud never dials it', async () => {
    for (const h of PRIVATE_SPELLINGS) assert.equal(isLocalOnlyHost(h), true, h);
    for (const h of ['::ffff:808:808', '2606:4700::1111', 'db.example.com']) assert.equal(isLocalOnlyHost(h), false, h);

    process.env.VERCEL = '1';
    assert.equal(needsAgent({ dbType: 'mssql', host: '::ffff:a00:5' }), true);
    await assert.rejects(
        openAdapter({ id: 1, userId: 42, dbType: 'mssql', host: '::ffff:a00:5', port: 1433, database: 'master' }),
        { code: 'AGENT_OFFLINE' },
    );
});

test('dial time: the server refuses private spellings on the cloud and metadata everywhere', async () => {
    process.env.VERCEL = '1';
    for (const h of PRIVATE_SPELLINGS) {
        await assert.rejects(assertDialAllowed(h), { code: 'HOST_NOT_ALLOWED' }, h);
    }
    // Every direct dial goes through resolvePoolConfig: Postgres, MySQL, MongoDB and adapters.
    await assert.rejects(
        resolvePoolConfig({ id: 2, dbType: 'postgresql', host: '::ffff:7f00:1', port: 5432 }),
        { code: 'HOST_NOT_ALLOWED' },
    );
    await assert.rejects(
        openAdapter({ id: 3, userId: 42, dbType: 'redis', host: '::ffff:c0a8:10a', port: 6379 }),
        { code: 'HOST_NOT_ALLOWED' },
    );
    // Behind an SSH tunnel the SSH host is what the server dials.
    await assert.rejects(
        resolvePoolConfig({ id: 4, host: 'db.internal', sshEnabled: true, sshHost: '::ffff:a00:9' }),
        { code: 'HOST_NOT_ALLOWED' },
    );

    process.env.PULSEDB_ALLOW_PRIVATE_NETWORKS = 'true';
    await assertDialAllowed('::ffff:a00:5'); // allowed: the operator opted in
    for (const h of METADATA_SPELLINGS) {
        await assert.rejects(assertDialAllowed(h), /cloud metadata/, h);
    }
    await assert.rejects(assertDialAllowed('[::ffff:a9fe:a9fe]\\SQLEXPRESS'), { code: 'HOST_NOT_ALLOWED' });
});
