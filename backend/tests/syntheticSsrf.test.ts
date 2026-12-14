// @ts-nocheck
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertAllowedHost, isMetadataAddress, isPrivateAddress, parseCheckTarget, privateNetworksAllowed } from '../services/ssrfGuard.js';
import { SyntheticMonitor } from '../services/syntheticMonitor.js';

const refused = async (host, opts) => {
    try {
        await assertAllowedHost(host, opts);
        return false;
    } catch (e) {
        assert.equal(e.status, 400);
        return true;
    }
};

test('cloud metadata is refused everywhere, private addresses only on the cloud deployment', async () => {
    for (const h of ['169.254.169.254', '::ffff:169.254.169.254', 'fd00:ec2::254', 'metadata.google.internal']) {
        assert.equal(isMetadataAddress(h), true, h);
        assert.equal(await refused(h, { allowPrivate: true }), true, `${h} even when private networks are allowed`);
    }
    for (const h of ['127.0.0.1', '10.1.2.3', '172.20.0.5', '192.168.1.10', '100.64.0.1', '::1', 'fc00::1', 'fe80::1', 'localhost', 'db.local', '[::1]']) {
        assert.equal(isPrivateAddress(h), true, h);
        assert.equal(await refused(h, { allowPrivate: false }), true, h);
        assert.equal(await refused(h, { allowPrivate: true }), false, `${h} allowed on a self-hosted install`);
    }
    for (const h of ['8.8.8.8', '172.32.0.1', '2606:4700::1111']) assert.equal(isPrivateAddress(h), false, h);
    // A public-looking name is checked by what it resolves to.
    assert.equal(await refused('localhost.', { allowPrivate: false }), true);
});

test('private networks: blocked on Vercel, allowed self-hosted, env override wins', () => {
    assert.equal(privateNetworksAllowed({ VERCEL: '1' }), false);
    assert.equal(privateNetworksAllowed({}), true);
    assert.equal(privateNetworksAllowed({ VERCEL: '1', PULSEDB_ALLOW_PRIVATE_NETWORKS: 'true' }), true);
    assert.equal(privateNetworksAllowed({ PULSEDB_ALLOW_PRIVATE_NETWORKS: 'false' }), false);
});

test('check targets: http(s) URLs or host:port only', () => {
    assert.deepEqual(parseCheckTarget('http', 'https://example.com/health'), { kind: 'http', url: 'https://example.com/health', host: 'example.com' });
    assert.deepEqual(parseCheckTarget('tcp', 'db.example.com:5432'), { kind: 'tcp', host: 'db.example.com', port: 5432 });
    assert.deepEqual(parseCheckTarget('tcp', '[2001:db8::1]:443'), { kind: 'tcp', host: '2001:db8::1', port: 443 });
    for (const [kind, target] of [
        ['http', 'file:///etc/passwd'],
        ['http', 'gopher://x/'],
        ['http', 'not a url'],
        ['http', 'https://user:pw@example.com/'],
        ['tcp', 'example.com'],
        ['tcp', 'example.com:70000'],
        ['ftp', 'example.com:21'],
    ]) {
        assert.throws(() => parseCheckTarget(kind, target), (e) => e.status === 400, `${kind} ${target}`);
    }
});

test('a saved check aimed at cloud metadata is refused when it runs, without any request', async () => {
    const realFetch = globalThis.fetch;
    let fetched = false;
    globalThis.fetch = async () => ((fetched = true), { status: 200, text: async () => 'secret' });
    try {
        const monitor = new SyntheticMonitor(null);
        const r = await monitor.runCheck({ id: 1, kind: 'http', target: 'http://169.254.169.254/latest/meta-data/' });
        assert.equal(r.ok, false);
        assert.match(r.error, /metadata/i);
        assert.equal(fetched, false);
        assert.equal(r.body_excerpt, undefined);
    } finally {
        globalThis.fetch = realFetch;
    }
});

test('checks do not follow redirects', async () => {
    const realFetch = globalThis.fetch;
    let init;
    globalThis.fetch = async (_url, i) => ((init = i), { status: 302, text: async () => '' });
    try {
        await new SyntheticMonitor(null).runCheck({ id: 2, kind: 'http', target: 'https://8.8.8.8/', expected_status: 302 });
        assert.equal(init.redirect, 'manual');
    } finally {
        globalThis.fetch = realFetch;
    }
});
