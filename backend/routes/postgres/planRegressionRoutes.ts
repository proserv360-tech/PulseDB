// @ts-nocheck — legacy JS migrated 2026-06-10; remove after typing this module (see docs/TS_MIGRATION.md)

// Extracted from server.ts.

import { authenticate as defaultAuthenticate } from '../../core/auth.js';
import { reqPool as defaultReqPool } from '../../core/connectionPools.js';
import { runReadOnly, validateExplainQuery } from '../../core/sqlGuard.js';
import { log } from '../../services/logger.js';
import { createPlanBaselineStore } from '../../services/planBaselineStore.js';

export default function registerPlanRegressionRoutes(app, deps = {}) {
    // Tests pass stubs; the server passes nothing.
    const authenticate = deps.authenticate || defaultAuthenticate;
    const reqPool = deps.reqPool || defaultReqPool;
    // ─────────────────────────────────────────────────────────────────────────────
    // QUERY PLAN REGRESSION
    // ─────────────────────────────────────────────────────────────────────────────
    // Baselines are scoped to the caller and the connection (req.query.connectionId,
    // which the frontend sends on every request), so users never see, compare
    // against or delete each other's plans. The store caps its own size.
    const planBaselines = createPlanBaselineStore(500);

    app.post('/api/regression/capture', authenticate, async (req, res) => {
        try {
            const { query, label } = req.body;
            if (!query) return res.status(400).json({ error: 'query required' });
            const validationError = validateExplainQuery(query);
            if (validationError) return res.status(400).json({ error: validationError });
            const dbPool = await reqPool(req);
            // EXPLAIN in a read-only transaction with a timeout, on one connection.
            {
                const result = await runReadOnly(dbPool, `EXPLAIN (COSTS, FORMAT JSON) ${query}`);
                const plan = result.rows[0]['QUERY PLAN'][0];
                const cost = plan['Plan']['Total Cost'];
                const fingerprint = Buffer.from(query.trim().toLowerCase()).toString('base64').slice(0, 32);
                const safeLabel = typeof label === 'string' ? label.slice(0, 120) : query.slice(0, 60);
                planBaselines.set(req.user?.id, req.query.connectionId, fingerprint, {
                    plan,
                    cost,
                    ts: new Date().toISOString(),
                    query,
                    label: safeLabel,
                });
                res.json({ fingerprint, cost, plan, message: 'Baseline captured' });
            }
        } catch (e) {
            log('ERROR', 'Regression capture error', { error: e.message });
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    app.post('/api/regression/compare', authenticate, async (req, res) => {
        try {
            const { query } = req.body;
            if (!query) return res.status(400).json({ error: 'query required' });
            const validationError = validateExplainQuery(query);
            if (validationError) return res.status(400).json({ error: validationError });
            const fingerprint = Buffer.from(query.trim().toLowerCase()).toString('base64').slice(0, 32);
            const baseline = planBaselines.get(req.user?.id, req.query.connectionId, fingerprint);

            const dbPool = await reqPool(req);
            // EXPLAIN in a read-only transaction with a timeout, on one connection.
            {
                const result = await runReadOnly(dbPool, `EXPLAIN (COSTS, FORMAT JSON) ${query}`);
                const currentPlan = result.rows[0]['QUERY PLAN'][0];
                const currentCost = currentPlan['Plan']['Total Cost'];

                if (!baseline) {
                    return res.json({ status: 'no_baseline', currentCost, currentPlan, fingerprint });
                }

                const costChange = ((currentCost - baseline.cost) / Math.max(baseline.cost, 0.001)) * 100;
                const regression = costChange > 20;
                res.json({
                    status: regression ? 'regression' : 'ok',
                    fingerprint,
                    costChange: Math.round(costChange * 10) / 10,
                    baseline: { cost: baseline.cost, plan: baseline.plan, ts: baseline.ts, label: baseline.label },
                    current: { cost: currentCost, plan: currentPlan },
                    regression,
                });
            }
        } catch (e) {
            log('ERROR', 'Regression compare error', { error: e.message });
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    app.get('/api/regression/baselines', authenticate, (req, res) => {
        const list = planBaselines.list(req.user?.id, req.query.connectionId).map((b) => ({
            fingerprint: b.fingerprint,
            label: b.label,
            cost: b.cost,
            ts: b.ts,
            queryPreview: b.query.slice(0, 120),
        }));
        res.json(list);
    });

    app.delete('/api/regression/baselines/:fp', authenticate, (req, res) => {
        planBaselines.delete(req.user?.id, req.query.connectionId, req.params.fp);
        res.json({ success: true });
    });
}
