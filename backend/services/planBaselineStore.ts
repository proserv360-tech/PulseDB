/**
 * services/planBaselineStore.ts
 * ─────────────────────────────
 * In-memory query plan baselines for the plan regression screen
 * (routes/postgres/planRegressionRoutes.ts).
 *
 * A baseline is a plan captured from someone's own database, so it is scoped
 * to the user and the connection it came from. The store used to be one map
 * keyed by query fingerprint alone: any user could list, compare against,
 * overwrite or delete anyone else's baselines.
 *
 * Size limits never let one user remove another's baselines: past
 * `maxPerUser`, a user's own oldest baseline makes room. `maxEntries` bounds
 * the whole store, and past it the baseline unused the longest goes (one, not
 * all). The cap used to clear the entire map, so 500 captures by one user
 * wiped everyone's baselines.
 */

export interface PlanBaseline {
    plan: unknown;
    cost: number;
    ts: string;
    query: string;
    label: string;
}

export function createPlanBaselineStore(maxEntries = 500, maxPerUser = 100) {
    // Map order is least recently used first: set() and get() move a key to the end.
    const baselines = new Map<string, PlanBaseline>();
    const scope = (userId: unknown, connectionId: unknown) => `${String(userId)}:${String(connectionId || 'default')}:`;

    return {
        set(userId: unknown, connectionId: unknown, fingerprint: string, baseline: PlanBaseline) {
            const key = scope(userId, connectionId) + fingerprint;
            baselines.delete(key);
            const own = `${String(userId)}:`;
            const ownKeys = [...baselines.keys()].filter((k) => k.startsWith(own));
            if (ownKeys.length >= maxPerUser) baselines.delete(ownKeys[0]);
            if (baselines.size >= maxEntries) baselines.delete(baselines.keys().next().value as string);
            baselines.set(key, baseline);
        },
        get(userId: unknown, connectionId: unknown, fingerprint: string) {
            const key = scope(userId, connectionId) + fingerprint;
            const baseline = baselines.get(key);
            if (baseline) {
                baselines.delete(key);
                baselines.set(key, baseline);
            }
            return baseline;
        },
        delete(userId: unknown, connectionId: unknown, fingerprint: string) {
            return baselines.delete(scope(userId, connectionId) + fingerprint);
        },
        /** The caller's baselines for one connection, with their bare fingerprints. */
        list(userId: unknown, connectionId: unknown) {
            const prefix = scope(userId, connectionId);
            const out: Array<PlanBaseline & { fingerprint: string }> = [];
            for (const [key, b] of baselines) {
                if (key.startsWith(prefix)) out.push({ fingerprint: key.slice(prefix.length), ...b });
            }
            return out;
        },
    };
}
