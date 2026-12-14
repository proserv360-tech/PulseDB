/**
 * tests/productionDependencies.test.ts
 * ────────────────────────────────────
 * Two backend/package.json rules behind a clean `npm audit --omit=dev`:
 *   - prisma and @prisma/client are not listed. Nothing imports them (Drizzle
 *     is the ORM), and drizzle-orm declares both as optional peers, so even as
 *     devDependencies they were installed as part of the production tree and
 *     brought the Prisma CLI's vulnerable `effect` chain into the audit.
 *   - snowflake-sdk starts at 3.4. Every 2.x release is inside
 *     GHSA-qqj6-54q6-cxv6 (driver logs sensitive data, fixed in 3.3.0) and
 *     depends on toml 3.x (prototype pollution and parser DoS advisories);
 *     3.4.0 is the first release that requires the patched toml 5.
 *
 * Run: npx tsx --test tests/productionDependencies.test.ts
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
const SECTIONS = ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'];

test('prisma and @prisma/client are not listed in any dependency section', () => {
    for (const section of SECTIONS) {
        for (const name of ['prisma', '@prisma/client']) {
            assert.equal(
                pkg[section]?.[name],
                undefined,
                `${name} is listed in ${section}; drizzle-orm's optional peer puts it in the production audit`,
            );
        }
    }
});

test('snowflake-sdk stays optional and starts at 3.4.0 or later', () => {
    const range = pkg.optionalDependencies?.['snowflake-sdk'];
    assert.ok(range, 'snowflake-sdk is an optional dependency (the adapter loads it lazily)');
    const m = /^[\^~]?(\d+)\.(\d+)\.(\d+)$/.exec(range);
    assert.ok(m, `expected a plain version range for snowflake-sdk, got ${range}`);
    const major = Number(m[1]);
    const minor = Number(m[2]);
    assert.ok(major > 3 || (major === 3 && minor >= 4), `snowflake-sdk ${range} allows releases with known advisories`);
});
