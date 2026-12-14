// @ts-nocheck
/**
 * Agent relay hardening:
 *   - a relayed connection's password is stored in agent_jobs encrypted
 *     (passwordEnc), and only the agent's claim gets it back in plain text;
 *   - the job row is deleted as soon as the requester has its result or gives up;
 *   - on a cloud deployment, a private SQL Server host with no agent online is
 *     refused with a clear message instead of being dialed from the server.
 *
 * pool.query is replaced by an in-memory agent_jobs table; nothing connects.
 */
import { test, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

// encryptionService needs a key; the relay needs an admin pool object to stub
// (pg does not connect until a query runs, and every query is stubbed below).
if (!process.env.ENCRYPTION_KEY) {
    process.env.ENCRYPTION_KEY = 'test-key-' + Buffer.from('y'.repeat(40)).toString('base64');
}
if (process.env.JWT_SECRET && process.env.JWT_SECRET === process.env.ENCRYPTION_KEY) {
    process.env.JWT_SECRET += '-distinct';
}
if (!process.env.DATABASE_URL) process.env.DATABASE_URL = 'postgres://test:test@127.0.0.1:1/test';

const { pool } = await import('../core/adminPool.js');
const relay = await import('../services/agentRelay.js');
const { decrypt } = await import('../services/encryptionService.js');
const { createAgentRelayAdapter } = await import('../services/dbAdapters/agentRelayAdapter.js');
const { openAdapter } = await import('../core/connectionPools.js');

const APP = 7;
const PASSWORD = 'S3cret-relay-pw!';
const jobs = new Map(); // id -> row; payload kept as the JSON text that was written
let agents = []; // what findAgentRoute's lookup returns
let sqlLog = [];
let seq = 0;

const originalQuery = pool.query;
pool.query = async (text, params = []) => {
    const sql = text.replace(/\s+/g, ' ').trim();
    sqlLog.push(sql);
    if (sql.startsWith('SELECT name, last_heartbeat_at FROM pgmonitoringtool.sdk_applications')) {
        return { rows: [{ name: 'MYPC agent', last_heartbeat_at: new Date() }] };
    }
    if (sql.startsWith('SELECT id, name, config->>')) return { rows: agents };
    if (sql.startsWith('INSERT INTO pgmonitoringtool.agent_jobs')) {
        const id = `00000000-0000-0000-0000-${String(++seq).padStart(12, '0')}`;
        jobs.set(id, { id, app_id: params[0], target: params[1], op: params[2], payload: params[3], status: 'queued' });
        return { rows: [{ id }] };
    }
    if (sql.startsWith('SELECT status, result, error FROM pgmonitoringtool.agent_jobs')) {
        const j = jobs.get(params[0]);
        return { rows: j ? [j] : [] };
    }
    if (sql.startsWith('DELETE FROM pgmonitoringtool.agent_jobs WHERE id')) {
        return { rows: [], rowCount: jobs.delete(params[0]) ? 1 : 0 };
    }
    if (sql.startsWith('DELETE FROM pgmonitoringtool.agent_jobs')) return { rows: [], rowCount: 0 }; // purge
    if (sql.startsWith("UPDATE pgmonitoringtool.agent_jobs SET status = 'running'")) {
        const claimed = [...jobs.values()].filter((j) => j.app_id === params[0] && j.status === 'queued');
        for (const j of claimed) j.status = 'running';
        // jsonb comes back from pg as an object.
        return { rows: claimed.map((j) => ({ id: j.id, target: j.target, op: j.op, payload: JSON.parse(j.payload) })) };
    }
    if (sql.startsWith('UPDATE pgmonitoringtool.agent_jobs SET status = $3')) {
        const j = jobs.get(params[0]);
        if (!j || j.app_id !== params[1] || j.status !== 'running') return { rows: [], rowCount: 0 };
        Object.assign(j, { status: params[2], result: params[3] && JSON.parse(params[3]), error: params[4] });
        return { rows: [], rowCount: 1 };
    }
    throw new Error(`agentRelaySecrets test: unexpected SQL: ${sql}`);
};

const savedEnv = { ...process.env };
after(() => {
    pool.query = originalQuery;
    process.env = savedEnv;
});
beforeEach(() => {
    jobs.clear();
    agents = [];
    sqlLog = [];
    delete process.env.VERCEL;
    delete process.env.PULSEDB_ROUTE_VIA_AGENT;
    delete process.env.PULSEDB_ALLOW_PRIVATE_NETWORKS;
});

/** Everything written to stdout/stderr while fn runs. */
async function captureOutput(fn) {
    const out = [];
    const w1 = process.stdout.write;
    const w2 = process.stderr.write;
    process.stdout.write = (chunk, ...rest) => (out.push(String(chunk)), w1.call(process.stdout, chunk, ...rest));
    process.stderr.write = (chunk, ...rest) => (out.push(String(chunk)), w2.call(process.stderr, chunk, ...rest));
    try {
        await fn();
    } finally {
        process.stdout.write = w1;
        process.stderr.write = w2;
    }
    return out.join('');
}

/** Play the agent once: claim a job, record what it saw, answer it. */
async function agentAnswers(result) {
    const claimed = await relay.claimJobs(APP, { waitMs: 5_000 });
    assert.equal(claimed.length, 1);
    const [job] = claimed;
    const stored = jobs.get(job.id).payload;
    assert.equal(await relay.completeJob(APP, job.id, { ok: true, result }), true);
    return { job, stored };
}

test('the job row stores the password encrypted; the claim gives the agent the plain password', async () => {
    let seen;
    const output = await captureOutput(async () => {
        const [result, agent] = await Promise.all([
            relay.runAgentJob({
                appId: APP,
                target: 'relay:MYPC/master',
                op: 'query',
                payload: { sql: 'SELECT 1', connection: { host: 'MYPC', user: 'sa', password: PASSWORD } },
            }),
            agentAnswers({ rows: [{ a: 1 }] }),
        ]);
        assert.deepEqual(result, { rows: [{ a: 1 }] });
        seen = agent;
    });

    // At rest: no plain-text password anywhere in the row's payload.
    assert.ok(!seen.stored.includes(PASSWORD), 'plain password in agent_jobs.payload');
    const stored = JSON.parse(seen.stored);
    assert.equal('password' in stored.connection, false);
    assert.equal(decrypt(stored.connection.passwordEnc), PASSWORD);
    assert.equal(stored.connection.user, 'sa');

    // The agent protocol is unchanged: it receives connection.password.
    assert.equal(seen.job.payload.connection.password, PASSWORD);
    assert.equal('passwordEnc' in seen.job.payload.connection, false);

    // Done and read: the row is gone right away.
    assert.equal(jobs.size, 0);
    assert.ok(!output.includes(PASSWORD), 'the password reached the log');
});

test('the job row is deleted when the requester gives up', async () => {
    await assert.rejects(
        relay.runAgentJob({ appId: APP, target: 't', op: 'ping', timeoutMs: 400 }),
        /did not answer within/,
    );
    assert.equal(jobs.size, 0);
    assert.ok(sqlLog.some((s) => s.startsWith('DELETE FROM pgmonitoringtool.agent_jobs WHERE id')));
});

test('the job row is deleted when the agent reports an error', async () => {
    const run = relay.runAgentJob({ appId: APP, target: 't', op: 'query', payload: { sql: 'x' } });
    const [job] = await relay.claimJobs(APP, { waitMs: 5_000 });
    await relay.completeJob(APP, job.id, { ok: false, error: 'Login failed' });
    await assert.rejects(run, /Login failed/);
    assert.equal(jobs.size, 0);
});

test('a relay adapter encrypts its login once and sends only passwordEnc', async () => {
    const adapter = createAgentRelayAdapter(
        { dbType: 'mssql', host: 'MYPC\\SQLEXPRESS', database: 'master', username: 'sa', password: PASSWORD },
        { id: APP, name: 'MYPC agent', machine: 'MYPC' },
    );
    const stored = [];
    for (let i = 0; i < 2; i++) {
        const [, agent] = await Promise.all([adapter.query('SELECT 1'), agentAnswers({ rows: [] })]);
        assert.equal(agent.job.payload.connection.password, PASSWORD);
        stored.push(agent.stored);
    }
    for (const s of stored) assert.ok(!s.includes(PASSWORD));
    // Same ciphertext for both jobs: the key derivation ran once, not per job.
    assert.equal(JSON.parse(stored[0]).connection.passwordEnc, JSON.parse(stored[1]).connection.passwordEnc);
    assert.equal(jobs.size, 0);
});

test('a job whose password cannot be decrypted fails instead of reaching the agent', async () => {
    jobs.set('bad', {
        id: 'bad',
        app_id: APP,
        target: 't',
        op: 'query',
        payload: JSON.stringify({ sql: 'x', connection: { host: 'MYPC', passwordEnc: 'aa:bb:cc' } }),
        status: 'queued',
    });
    const claimed = await relay.claimJobs(APP, { waitMs: 0 });
    assert.deepEqual(claimed, []);
    assert.equal(jobs.get('bad').status, 'error');
    assert.match(jobs.get('bad').error, /could not decrypt the saved password/);
});

test('jobs without a login pass through the claim unchanged', async () => {
    assert.deepEqual(relay.sealConnection({ host: 'h', password: null }), { host: 'h' });
    const run = relay.runAgentJob({ appId: APP, target: 'db1', op: 'query', payload: { sql: 'SELECT 2', database: 'x' } });
    const [job] = await relay.claimJobs(APP, { waitMs: 5_000 });
    assert.deepEqual(job.payload, { sql: 'SELECT 2', database: 'x' });
    await relay.completeJob(APP, job.id, { ok: true, result: {} });
    await run;
});

// ── Direct dial when the agent is offline ────────────────────────────────────

const PRIVATE_MSSQL = { id: 1, userId: 42, dbType: 'mssql', host: 'MYPC\\SQLEXPRESS', port: 1433, database: 'master' };

test('cloud: a private SQL Server host with no agent online is refused, not dialed', async () => {
    // Forced agent routing on a server that may not reach private networks.
    process.env.PULSEDB_ROUTE_VIA_AGENT = '1';
    process.env.PULSEDB_ALLOW_PRIVATE_NETWORKS = 'false';
    await assert.rejects(openAdapter(PRIVATE_MSSQL), (e) => {
        assert.equal(e.code, 'AGENT_OFFLINE');
        assert.match(e.message, /^No PulseDB Agent is online for MYPC\\SQLEXPRESS\. /);
        assert.match(e.message, /run setup\.cmd from the agent folder \(on a server: Run as administrator\)/);
        return true;
    });
    // Only the agent lookup ran; nothing tried the host.
    assert.equal(sqlLog.length, 1);
    assert.match(sqlLog[0], /FROM pgmonitoringtool\.sdk_applications/);

    // No user to look agents up for: still never a direct dial.
    await assert.rejects(openAdapter({ ...PRIVATE_MSSQL, userId: null }), { code: 'AGENT_OFFLINE' });

    process.env.PULSEDB_ROUTE_VIA_AGENT = '';
    delete process.env.PULSEDB_ALLOW_PRIVATE_NETWORKS;
    process.env.VERCEL = '1';
    await assert.rejects(openAdapter(PRIVATE_MSSQL), { code: 'AGENT_OFFLINE' });
});

test('cloud with PULSEDB_ALLOW_PRIVATE_NETWORKS=true: an online agent is used, and without one the server dials', async () => {
    process.env.VERCEL = '1';
    process.env.PULSEDB_ALLOW_PRIVATE_NETWORKS = 'true';
    assert.equal(relay.needsAgent({ dbType: 'mssql', host: '10.0.0.5' }), false);
    assert.equal(relay.needsAgent({ dbType: 'mssql', host: 'MYPC\\SQLEXPRESS' }), false);

    agents = [{ id: APP, name: 'MYPC agent', machine: 'MYPC' }];
    assert.equal((await openAdapter(PRIVATE_MSSQL)).viaAgent, true, 'still relayed while the agent is online');

    // No agent online: past the agent check to the dial itself. The metadata
    // address makes the dial-time check refuse at once instead of connecting.
    agents = [];
    await assert.rejects(openAdapter({ ...PRIVATE_MSSQL, host: '169.254.169.254' }), (e) => {
        assert.equal(e.code, 'HOST_NOT_ALLOWED');
        return true;
    });
});

test('several online agents for one machine: the one that registered it first gets the jobs', async () => {
    process.env.VERCEL = '1';
    // As the lookup returns them (oldest first): the real agent, then a newer
    // key of the same user claiming the same machine.
    agents = [
        { id: 5, name: 'MYPC agent', machine: 'MYPC' },
        { id: 9, name: 'MYPC agent', machine: 'MYPC' },
    ];
    const route = await relay.findAgentRoute({ dbType: 'mssql', host: 'MYPC\\SQLEXPRESS', userId: 42 });
    assert.equal(route.id, 5);
    const lookup = sqlLog.find((s) => s.startsWith('SELECT id, name, config->>'));
    assert.match(lookup, /ORDER BY id$/, 'oldest first, not the freshest heartbeat');
});

test('cloud: with an agent online the connection is relayed through it', async () => {
    process.env.PULSEDB_ROUTE_VIA_AGENT = '1';
    agents = [{ id: APP, name: 'MYPC agent', machine: 'MYPC' }];
    const adapter = await openAdapter(PRIVATE_MSSQL);
    assert.equal(adapter.viaAgent, true);
    assert.equal(jobs.size, 0, 'opening the adapter queues no job by itself');
});

test('needsAgent: only cloud mode, agent engines and private hosts', () => {
    assert.equal(relay.needsAgent({ dbType: 'mssql', host: 'MYPC' }), false, 'self-hosted dials directly');
    process.env.VERCEL = '1';
    assert.equal(relay.needsAgent({ dbType: 'mssql', host: 'MYPC' }), true);
    assert.equal(relay.needsAgent({ dbType: 'sqlserver', host: '192.168.1.5' }), true);
    assert.equal(relay.needsAgent({ dbType: 'mssql', host: 'db.example.com' }), false);
    assert.equal(relay.needsAgent({ dbType: 'postgresql', host: 'localhost' }), false);
});
