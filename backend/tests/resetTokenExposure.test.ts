// @ts-nocheck
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { exposeResetTokenForDev } from '../core/resetTokenPolicy.js';

test('forgot-password never returns the reset token unless a developer opts in', () => {
    // The old rule returned it whenever NODE_ENV was not "production": a server
    // with NODE_ENV unset or "development" (as in .env.example) gave anyone a
    // token to reset any account, including admin.
    assert.equal(exposeResetTokenForDev({}), false);
    assert.equal(exposeResetTokenForDev({ NODE_ENV: 'development' }), false);
    assert.equal(exposeResetTokenForDev({ NODE_ENV: 'test' }), false);

    assert.equal(exposeResetTokenForDev({ PULSEDB_DEV_RESET_TOKENS: '1' }), true, 'local opt-in');
    assert.equal(exposeResetTokenForDev({ PULSEDB_DEV_RESET_TOKENS: '1', NODE_ENV: 'production' }), false);
    assert.equal(exposeResetTokenForDev({ PULSEDB_DEV_RESET_TOKENS: '1', VERCEL: '1' }), false);
    assert.equal(exposeResetTokenForDev({ PULSEDB_DEV_RESET_TOKENS: 'true' }), false, 'only the exact value 1');
});
