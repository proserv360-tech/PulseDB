/**
 * tests/planBaselineStore.test.ts
 * ───────────────────────────────
 * The per-user plan baseline store (services/planBaselineStore.ts) cleared the
 * whole map once it held 500 entries, so one user capturing 500 queries wiped
 * every other user's baselines. A user now only ever makes room from their own
 * baselines, and the overall cap drops the least recently used one.
 *
 * Run: npx tsx --test tests/planBaselineStore.test.ts
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';

import { createPlanBaselineStore } from '../services/planBaselineStore.js';

const baseline = (query: string) => ({ plan: {}, cost: 1, ts: new Date(0).toISOString(), query, label: query });

test("one user's captures never remove another user's baselines", () => {
    const store = createPlanBaselineStore(500, 100);
    store.set('B', 1, 'fpB', baseline('select b'));
    for (let i = 0; i < 600; i++) store.set('A', 1, `fp${i}`, baseline(`select ${i}`));

    assert.equal(store.get('B', 1, 'fpB')?.query, 'select b');
    // A keeps its newest 100; its own oldest made room.
    const own = store.list('A', 1).map((b) => b.fingerprint);
    assert.equal(own.length, 100);
    assert.equal(own[0], 'fp500');
    assert.equal(store.get('A', 1, 'fp499'), undefined);
    assert.equal(store.get('A', 1, 'fp599')?.query, 'select 599');
});

test("the per-user cap counts all of a user's connections", () => {
    const store = createPlanBaselineStore(500, 3);
    store.set('A', 1, 'x', baseline('1x'));
    store.set('A', 2, 'y', baseline('2y'));
    store.set('A', 1, 'z', baseline('1z'));
    store.set('A', 2, 'w', baseline('2w'));
    assert.equal(store.get('A', 1, 'x'), undefined, 'the oldest of the user, on any connection');
    assert.deepEqual(
        [...store.list('A', 1), ...store.list('A', 2)].map((b) => b.fingerprint).sort(),
        ['w', 'y', 'z'],
    );
});

test('re-capturing a query replaces it without counting twice', () => {
    const store = createPlanBaselineStore(500, 2);
    store.set('A', 1, 'q', baseline('v1'));
    store.set('A', 1, 'r', baseline('r'));
    store.set('A', 1, 'q', baseline('v2'));
    assert.equal(store.get('A', 1, 'q')?.query, 'v2');
    assert.equal(store.get('A', 1, 'r')?.query, 'r');
});

test('past the overall cap only the least recently used baseline goes', () => {
    const store = createPlanBaselineStore(3, 10);
    store.set('A', 1, 'a', baseline('a'));
    store.set('B', 1, 'b', baseline('b'));
    store.set('C', 1, 'c', baseline('c'));
    store.get('A', 1, 'a'); // used again: now the most recent
    store.set('D', 1, 'd', baseline('d'));
    assert.equal(store.get('B', 1, 'b'), undefined);
    assert.equal(store.get('A', 1, 'a')?.query, 'a');
    assert.equal(store.get('C', 1, 'c')?.query, 'c');
    assert.equal(store.get('D', 1, 'd')?.query, 'd');
});
