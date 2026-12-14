// @ts-nocheck
/**
 * tests/snowflakeDriver.test.ts
 * ─────────────────────────────
 * snowflake-sdk moved from 1.15 to 3.x to clear its advisories. There is no
 * Snowflake account to test against, so SnowflakeAdapter runs here against
 * the real 3.x driver with only the login round trip stubbed: the options the
 * adapter builds must pass the driver's validation, execute() must still
 * report through complete(), and destroy() must still call back.
 *
 * Run: npx tsx --test tests/snowflakeDriver.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

import { SnowflakeAdapter } from '../services/dbAdapters/SnowflakeAdapter.js';

// From 2.x the driver probes cloud metadata endpoints as soon as it loads, and
// the sockets that leaves behind hold the test process open for about 10 s.
process.env.SNOWFLAKE_DISABLE_PLATFORM_DETECTION = 'true';

const require = createRequire(import.meta.url);
let installed = true;
try {
    require.resolve('snowflake-sdk');
} catch {
    installed = false;
}
const skip = installed ? false : 'snowflake-sdk is an optional dependency and is not installed';

// The same module object the adapter loads, with its default logging (INFO
// lines on stdout plus ./snowflake.log) switched off.
async function loadDriver() {
    const mod = await import('snowflake-sdk');
    const snowflake = mod.default || mod;
    snowflake.configure({ logLevel: 'OFF' });
    return snowflake;
}

test('the installed driver is 3.x and loads the way the adapter imports it', { skip }, async () => {
    const { version } = require('snowflake-sdk/package.json');
    assert.ok(Number(version.split('.')[0]) >= 3, `snowflake-sdk ${version} is installed`);
    const snowflake = await loadDriver();
    for (const fn of ['createConnection', 'configure']) assert.equal(typeof snowflake[fn], 'function');
});

test('connect() rejects with the driver validation error when no account is set', { skip }, async () => {
    const snowflake = await loadDriver();
    const adapter = new SnowflakeAdapter({ username: 'pulse', password: 'pw' });
    await assert.rejects(adapter.connect(), (err) => err.code === snowflake.ErrorCode.ERR_CONN_CREATE_MISSING_ACCOUNT);
    assert.equal(adapter.connection, null);
    assert.equal(adapter.connected, false);
});

test('the adapter options pass 3.x validation and its callbacks still settle', { skip }, async (t) => {
    const snowflake = await loadDriver();
    const realCreate = snowflake.createConnection;
    let created = null;
    t.mock.method(snowflake, 'createConnection', (options) => {
        created = realCreate(options);
        // Stand in for the login round trip; everything else is the real driver.
        created.connect = (cb) => {
            cb(null, created);
            return created;
        };
        return created;
    });

    const adapter = new SnowflakeAdapter({
        account: 'pulse-test',
        username: 'pulse',
        password: 'pw',
        warehouse: 'WH',
        database: 'DB',
        role: 'ANALYST',
    });
    await adapter.connect();
    assert.equal(adapter.connected, true);
    assert.equal(adapter.connection, created);

    // The session never logged in, so execute() reports an error through complete().
    await assert.rejects(
        adapter.executeQuery('SELECT ?', [1]),
        (err) => err.code === snowflake.ErrorCode.ERR_CONN_REQUEST_STATUS_PRISTINE,
    );

    // destroy() calls back even when there is nothing to tear down.
    await adapter.disconnect();
    assert.equal(adapter.connected, false);
});
