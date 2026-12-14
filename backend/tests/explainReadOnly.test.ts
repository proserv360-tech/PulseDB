// @ts-nocheck
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { runReadOnly, validateExplainQuery } from '../core/sqlGuard.js';

test('EXPLAIN input: functions that act from inside a SELECT are refused', () => {
    for (const sql of [
        'SELECT pg_terminate_backend(pid) FROM pg_stat_activity',
        'SELECT pg_catalog.pg_cancel_backend(42)',
        'SELECT "pg_terminate_backend"(pid) FROM pg_stat_activity',
        'SELECT U&"pg\\005fsleep"(10)',
        "SELECT setval('s', 1)",
        "SELECT nextval('s')",
        'SELECT pg_sleep(60)',
        'SELECT pg_reload_conf()',
        'SELECT pg_stat_reset()',
        "SELECT dblink_exec('host=x', 'DROP TABLE t')",
        "SELECT lo_unlink(1234)",
        "SELECT set_config('statement_timeout', '0', false)",
        'SELECT pg_advisory_lock(1)',
    ]) {
        assert.ok(validateExplainQuery(sql), sql);
    }
    for (const sql of ['SELECT 1', 'SELECT name, count(*) FROM orders GROUP BY name', 'SELECT * FROM t WHERE id = $1']) {
        assert.equal(validateExplainQuery(sql), null, sql);
    }
});

/** A pool whose connections record what they were sent. */
function fakePool({ failOn } = {}) {
    const clients = [];
    return {
        clients,
        connect: async () => {
            const c = {
                sent: [],
                released: undefined,
                query: async (sql) => {
                    c.sent.push(sql);
                    if (failOn && sql.startsWith(failOn)) throw new Error('boom');
                    return { rows: [{ 'QUERY PLAN': [{}] }] };
                },
                release: (err) => (c.released = err ?? null),
            };
            clients.push(c);
            return c;
        },
    };
}

test('runReadOnly: one connection, read-only, timeout, always rolled back', async () => {
    const pool = fakePool();
    await runReadOnly(pool, 'EXPLAIN SELECT 1');
    assert.equal(pool.clients.length, 1);
    assert.deepEqual(pool.clients[0].sent, ['BEGIN TRANSACTION READ ONLY', 'SET LOCAL statement_timeout = 5000', 'EXPLAIN SELECT 1', 'ROLLBACK']);
    assert.equal(pool.clients[0].released, null, 'returned to the pool');

    const failing = fakePool({ failOn: 'EXPLAIN' });
    await assert.rejects(runReadOnly(failing, 'EXPLAIN SELECT broken'));
    assert.equal(failing.clients[0].sent.at(-1), 'ROLLBACK', 'rolled back after an error too');

    const noRollback = fakePool({ failOn: 'ROLLBACK' });
    await runReadOnly(noRollback, 'EXPLAIN SELECT 1');
    assert.ok(noRollback.clients[0].released instanceof Error, 'a connection that cannot roll back is discarded');
});

test('runReadOnly: a MySQL pool (no connect()) gets a clear 400', async () => {
    await assert.rejects(runReadOnly({ query: async () => ({}) }, 'EXPLAIN SELECT 1'), (e) => e.status === 400);
});
