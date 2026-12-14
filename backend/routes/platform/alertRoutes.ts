// @ts-nocheck — legacy JS migrated 2026-06-10; remove after typing this module (see docs/TS_MIGRATION.md)

// Recent alerts (WebSocket polling fallback) and alert rule CRUD.
// Extracted from server.ts.

import { pool as adminPool } from '../../core/adminPool.js';
import { alerts } from '../../core/alerting.js';
import { authenticate as defaultAuthenticate } from '../../core/auth.js';
import { requireRole } from '../../middleware/authenticate.js';
import { log } from '../../services/logger.js';

export default function registerAlertRoutes(app, deps = {}) {
    // Tests pass a stub pool and authenticate; the server passes nothing.
    const pool = deps.pool || adminPool;
    const authenticate = deps.authenticate || defaultAuthenticate;
    // Alert rules here are global config: every user sees and is alerted by
    // them. Changing them is for platform admins.
    const adminOnly = requireRole('admin', 'super_admin');

    // ─────────────────────────────────────────────────────────────────────────────
    // ALERTS RECENT (HTTP polling fallback for WebSocket)
    // ─────────────────────────────────────────────────────────────────────────────

    app.get('/api/alerts/recent', authenticate, async (req, res) => {
        try {
            const limit = Math.min(parseInt(req.query.limit || '10', 10), 100);
            const recent = await alerts.getRecent(limit, false);
            res.json({ alerts: recent, count: recent.length, timestamp: new Date().toISOString() });
        } catch (e) {
            log('WARN', `Handler error ${req.method} ${req.path}`, { error: e.message });
            res.json({ alerts: [], count: 0, timestamp: new Date().toISOString() });
        }
    });

    // ═══════════════════════════════════════════════════════════════════════════════
    // PHASE 1–4 ENDPOINTS — Alert Rules, Pool Metrics, Schema, Observability,
    //                        OpenTelemetry, Retention
    // ═══════════════════════════════════════════════════════════════════════════════

    /* ── Alert Rules CRUD ─────────────────────────────────────────────────────────
     * Rules live in pgmonitoringtool.alert_rules (migration 0026). They previously
     * shared the `alerts` table behind an `alert_type = 'rule'` discriminator,
     * because alert_rules had never been created — which meant rules and runtime
     * alert events competed for one table with two incompatible shapes.
     *
     * The API still speaks `channels: string[]` to the frontend; the table stores
     * notify_email / notify_slack booleans, so the two are mapped at the boundary.
     * ────────────────────────────────────────────────────────────────────────── */

    const ruleChannels = (row) => {
        const out: string[] = [];
        if (row.notify_email) out.push('email');
        if (row.notify_slack) out.push('slack');
        return out;
    };
    const hasChannel = (channels, name) => Array.isArray(channels) && channels.includes(name);

    // The global rules: the only ones this screen lists and the only ones its
    // writes change. A workspace's expression rules (/api/alerts/dsl) belong to
    // that workspace; listing them here showed rules the edits then could not
    // find. to_jsonb reads workspace_id where the column exists: databases that
    // never ran migration 0001 have no such column, and every rule there is global.
    const GLOBAL_RULE = `(to_jsonb(r) ->> 'workspace_id') IS NULL`;

    app.get('/api/alerts/rules', authenticate, async (req, res) => {
        try {
            const { rows } = await pool.query(`
            SELECT id, name, description, metric, condition, threshold, severity,
                   enabled, cooldown_minutes, notify_email, notify_slack,
                   connection_id, created_at, updated_at
            FROM pgmonitoringtool.alert_rules r
            WHERE ${GLOBAL_RULE}
            ORDER BY created_at DESC
        `);
            res.json(rows.map((r) => ({ ...r, channels: ruleChannels(r) })));
        } catch (e) {
            // Previously this swallowed the error and returned [], so a missing
            // table was indistinguishable from "no rules configured".
            log('ERROR', `[/api/alerts/rules GET] ${e.message}`);
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    app.post('/api/alerts/rules', authenticate, adminOnly, async (req, res) => {
        try {
            const { name, description, metric, condition, threshold, severity, enabled, channels } = req.body;
            if (!name || !metric || !condition || threshold === undefined || threshold === null) {
                return res.status(400).json({ error: 'name, metric, condition and threshold are required' });
            }
            const { rows } = await pool.query(
                `
            INSERT INTO pgmonitoringtool.alert_rules
                (name, description, metric, condition, threshold, severity,
                 enabled, notify_email, notify_slack, created_by)
            VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
            RETURNING id
        `,
                [
                    name,
                    description || '',
                    metric,
                    condition,
                    Number(threshold),
                    severity || 'warning',
                    enabled !== false,
                    hasChannel(channels, 'email'),
                    hasChannel(channels, 'slack'),
                    req.user?.id ?? null,
                ],
            );
            res.json({ success: true, id: rows[0].id });
        } catch (e) {
            log('ERROR', `[/api/alerts/rules POST] ${e.message}`);
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    app.post('/api/alerts/rules/:id', authenticate, adminOnly, async (req, res) => {
        try {
            const { name, description, metric, condition, threshold, severity, enabled, channels } = req.body;
            const { rowCount } = await pool.query(
                `
            UPDATE pgmonitoringtool.alert_rules r
            SET name         = COALESCE($1, name),
                description  = COALESCE($2, description),
                metric       = COALESCE($3, metric),
                condition    = COALESCE($4, condition),
                threshold    = COALESCE($5, threshold),
                severity     = COALESCE($6, severity),
                enabled      = COALESCE($7, enabled),
                notify_email = $8,
                notify_slack = $9,
                updated_at   = now()
            WHERE r.id = $10
              AND ${GLOBAL_RULE}
        `,
                [
                    name ?? null,
                    description ?? null,
                    metric ?? null,
                    condition ?? null,
                    threshold === undefined || threshold === null ? null : Number(threshold),
                    severity ?? null,
                    enabled ?? null,
                    hasChannel(channels, 'email'),
                    hasChannel(channels, 'slack'),
                    req.params.id,
                ],
            );
            if (rowCount === 0) return res.status(404).json({ error: 'Rule not found' });
            res.json({ success: true });
        } catch (e) {
            log('ERROR', `[/api/alerts/rules/:id POST] ${e.message}`);
            res.status(500).json({ error: 'Internal server error' });
        }
    });

    app.delete('/api/alerts/rules/:id', authenticate, adminOnly, async (req, res) => {
        try {
            // Scoped to alert_rules. The previous version deleted from `alerts` by
            // id with no alert_type guard, so a rule id colliding with an event id
            // would have deleted the event instead. Rules that belong to a
            // workspace (the expression rules of /api/alerts/dsl) are left to
            // that workspace, here and in the update above.
            const { rowCount } = await pool.query(
                `DELETE FROM pgmonitoringtool.alert_rules r WHERE r.id = $1 AND ${GLOBAL_RULE}`,
                [req.params.id],
            );
            if (rowCount === 0) return res.status(404).json({ error: 'Rule not found' });
            res.json({ success: true });
        } catch (e) {
            log('ERROR', `[/api/alerts/rules/:id DELETE] ${e.message}`);
            res.status(500).json({ error: 'Internal server error' });
        }
    });
}
