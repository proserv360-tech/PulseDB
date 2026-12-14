// @ts-nocheck
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getMetricStats, parseBucketInterval } from '../services/otelService.js';

test('metric stats interval: plain durations only', () => {
    assert.equal(parseBucketInterval('5 minutes'), 300);
    assert.equal(parseBucketInterval('1 hour'), 3600);
    assert.equal(parseBucketInterval('30 seconds'), 30);
    assert.equal(parseBucketInterval(' 1 Day '), 86_400);
    for (const bad of [
        "hour', timestamp) as bucket, (SELECT password_hash FROM pgmonitoringtool.users LIMIT 1)::numeric --",
        "5 minutes'; DROP TABLE x; --",
        'minute',
        '0 seconds',
        '999999 days',
        '',
        null,
    ]) {
        assert.throws(() => parseBucketInterval(bad), (e) => e.status === 400, String(bad));
    }
});

test('metric stats: the interval reaches Postgres only as a parameter', async () => {
    let sent;
    const pool = { query: async (sql, params) => ((sent = { sql, params }), { rows: [] }) };
    await getMetricStats(pool, 'cpu', '5 minutes', { startTime: 1000 });
    assert.ok(!sent.sql.includes('minute'), 'no interval text in the SQL');
    assert.deepEqual(sent.params, ['cpu', 1000, 300]);

    await assert.rejects(getMetricStats(pool, 'cpu', "1 hour') --"), (e) => e.status === 400);
});
