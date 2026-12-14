// @ts-nocheck — new module 2026-10 (see docs/TS_MIGRATION.md)
/**
 * PulseDB Agent relay (db/migrations/0037_agent_relay.sql).
 *
 * A cloud PulseDB cannot open connections to a database on someone's PC or
 * LAN. The PulseDB Agent runs next to that database instead, keeps its
 * credentials locally, and only ever talks to PulseDB outbound:
 *
 *   runAgentJob()  INSERT a job, then poll for its result
 *   claimJobs()    the agent's long-poll: hand out queued jobs
 *   completeJob()  the agent posts a result
 *
 * Postgres is the broker so this works on serverless hosts, where the request
 * that needs data and the request the agent is polling on are different
 * function instances.
 */
import { pool } from '../core/adminPool.js';
import { decrypt, encrypt } from './encryptionService.js';
import { log } from './logger.js';
import { isPrivateAddress, parseIp, privateNetworksAllowed } from './ssrfGuard.js';

const S = 'pgmonitoringtool';

/** Engines the agent can serve (adapter methods all funnel through query()). */
export const AGENT_ENGINES = new Set(['mssql']);

// The agent checks in at least every ~10s (each claim refreshes the SDK app's
// last_heartbeat_at), so a minute of silence means it is not running.
const OFFLINE_AFTER_MS = 60_000;
// A job the agent has not picked up within this window is abandoned: the
// requester has given up and the result would go nowhere.
const JOB_PICKUP_WINDOW = '60 seconds';
const RESULT_POLL_MS = 300;
const CLAIM_POLL_MS = 500;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * A host only something on the user's own network can reach: a computer name
 * (MYPC, MYPC\SQLEXPRESS), localhost, a private IP, or a *.local-style name.
 */
export function isLocalOnlyHost(host) {
    const h = String(host || '')
        .trim()
        .split('\\')[0]
        .toLowerCase();
    if (!h) return false;
    if (['localhost', '.', '(local)'].includes(h)) return true;
    // An IP literal however it is written (::ffff:a00:5 is 10.0.0.5, :: and
    // 0:0:0:0:0:0:0:1 are local): private, loopback, link-local and unspecified
    // addresses are on someone's own network. Any other spelling used to read
    // as a public host and was dialed from the server.
    if (parseIp(h)) return isPrivateAddress(h);
    if (/\.(local|lan|internal|home|corp|localdomain)$/.test(h)) return true;
    return !h.includes('.') && !h.includes(':'); // single-label computer name
}

const normEngine = (t) => {
    const s = String(t || '').toLowerCase();
    return s === 'sqlserver' || s === 'sql-server' ? 'mssql' : s;
};

/** Cloud deployments (or PULSEDB_ROUTE_VIA_AGENT=1) reach private hosts through an agent. */
const routeViaAgent = () => process.env.VERCEL === '1' || process.env.PULSEDB_ROUTE_VIA_AGENT === '1';

/** Does this connection go through the user's PulseDB Agent when one is online? */
function agentRoutable({ dbType, host }) {
    return routeViaAgent() && AGENT_ENGINES.has(normEngine(dbType)) && isLocalOnlyHost(host);
}

/**
 * Must this connection go through a PulseDB Agent? True on a cloud deployment
 * for an engine the agent serves on a private/local host. Such a host is never
 * dialed from the server: with no agent online the caller reports that instead.
 * Not when the server may reach private networks itself
 * (PULSEDB_ALLOW_PRIVATE_NETWORKS=true, e.g. a cloud deployment with private
 * networking): an online agent is still used, and without one the server dials.
 * (A connection behind an SSH tunnel is reached from the SSH server; callers
 * check that themselves.)
 */
export function needsAgent({ dbType, host }) {
    return agentRoutable({ dbType, host }) && !privateNetworksAllowed();
}

/** The error for a connection that needs an agent when none of the user's agents is online. */
export function agentOfflineError(host) {
    return Object.assign(
        new Error(
            `No PulseDB Agent is online for ${host}. On that machine, run setup.cmd from the agent folder ` +
                '(on a server: Run as administrator).',
        ),
        { code: 'AGENT_OFFLINE' },
    );
}

/**
 * On a cloud deployment, which online PulseDB Agent of this user can reach a
 * connection's private/local host? Lets an ordinary connection (host
 * "MYPC\SQLEXPRESS", a SQL login) work from the cloud: the agent dials it with
 * the connection's own credentials. Prefers the agent running on the named
 * machine; otherwise the user's only online agent. Self-hosted installs reach
 * such hosts directly and are not routed (PULSEDB_ROUTE_VIA_AGENT=1 forces it).
 *
 * When several online agents claim the same machine, the oldest wins: the one
 * that registered it first. Preferring the freshest heartbeat let any holder of
 * a newer key of this user (each claim refreshes it) take the jobs, with the
 * relayed passwords in them, away from the real agent.
 * @returns {Promise<{ id: number, name: string, machine: string|null } | null>}
 */
export async function findAgentRoute({ dbType, host, userId }) {
    if (!pool || !userId || !agentRoutable({ dbType, host })) return null;
    const { rows } = await pool.query(
        `SELECT id, name, config->>'machine' AS machine
           FROM ${S}.sdk_applications
          WHERE status = 'active' AND created_by = $1
            AND config->>'pulsedbAgent' = 'true'
            AND config->'capabilities' ? 'relay'
            AND last_heartbeat_at > now() - interval '${OFFLINE_AFTER_MS / 1000} seconds'
          ORDER BY id`,
        [userId],
    );
    if (!rows.length) return null;
    const machine = String(host).trim().split('\\')[0].toLowerCase();
    return rows.find((r) => (r.machine || '').toLowerCase() === machine) || (rows.length === 1 ? rows[0] : null);
}

/** "45 seconds ago", "12 minutes ago", "3 hours ago", "15 days ago". */
export function ago(ms) {
    const s = Math.max(0, Math.round(ms / 1000));
    const [n, unit] = s < 120 ? [s, 'second'] : s < 7200 ? [Math.round(s / 60), 'minute'] : s < 172_800 ? [Math.round(s / 3600), 'hour'] : [Math.round(s / 86_400), 'day'];
    return `${n} ${unit}${n === 1 ? '' : 's'} ago`;
}

/**
 * A relayed connection's login as it may be stored in agent_jobs: the password
 * encrypted (passwordEnc) with the key that protects saved connection
 * passwords, never in plain text. claimJobs decrypts it for the agent.
 */
export function sealConnection(conn) {
    if (!conn || !Object.prototype.hasOwnProperty.call(conn, 'password')) return conn;
    const { password, ...rest } = conn;
    return password ? { ...rest, passwordEnc: encrypt(String(password)) } : rest;
}

const sealPayload = (payload) =>
    payload?.connection ? { ...payload, connection: sealConnection(payload.connection) } : payload;

// Decrypting is a deliberately slow key derivation, and every job of one
// adapter carries the same ciphertext: remember a few recent ones.
const opened = new Map();
const OPENED_MAX = 64;

function openPassword(passwordEnc) {
    let password = opened.get(passwordEnc);
    if (password === undefined) {
        password = decrypt(passwordEnc);
        if (opened.size >= OPENED_MAX) opened.delete(opened.keys().next().value);
        opened.set(passwordEnc, password);
    }
    return password;
}

/** The payload as the agent expects it: the stored passwordEnc turned back into password. */
function openPayload(payload) {
    const p = typeof payload === 'string' ? JSON.parse(payload || '{}') : payload || {};
    if (!p.connection?.passwordEnc) return p;
    const { passwordEnc, ...rest } = p.connection;
    return { ...p, connection: { ...rest, password: openPassword(passwordEnc) } };
}

/**
 * Run one operation on an agent and wait for its result.
 * @returns {Promise<object>} the agent's result payload
 */
export async function runAgentJob({ appId, target, op, payload = {}, timeoutMs = 25_000 }) {
    const {
        rows: [app],
    } = await pool.query(`SELECT name, last_heartbeat_at FROM ${S}.sdk_applications WHERE id = $1`, [appId]);
    if (!app) throw new Error('The PulseDB Agent for this connection no longer exists.');
    const seenMs = app.last_heartbeat_at ? Date.now() - new Date(app.last_heartbeat_at).getTime() : Infinity;
    if (seenMs > OFFLINE_AFTER_MS) {
        const when = Number.isFinite(seenMs) ? ` (last seen ${ago(seenMs)})` : '';
        throw new Error(
            `PulseDB Agent "${app.name}" is offline${when}. On that machine, run setup.cmd from the agent folder ` +
                '(on a server: right-click → Run as administrator, so it keeps running when nobody is signed in).',
        );
    }

    if (Math.random() < 0.05) purgeStaleJobs().catch(() => {});

    // The row is in the admin database until the requester deletes it: no plain-text password in it.
    const {
        rows: [job],
    } = await pool.query(
        `INSERT INTO ${S}.agent_jobs (app_id, target, op, payload) VALUES ($1, $2, $3, $4) RETURNING id`,
        [appId, target, op, JSON.stringify(sealPayload(payload))],
    );
    const deadline = Date.now() + timeoutMs;
    try {
        while (Date.now() < deadline) {
            await sleep(RESULT_POLL_MS);
            const {
                rows: [r],
            } = await pool.query(`SELECT status, result, error FROM ${S}.agent_jobs WHERE id = $1`, [job.id]);
            if (!r) throw new Error('The agent job disappeared before it finished.');
            if (r.status === 'done') return r.result ?? {};
            if (r.status === 'error') throw new Error(r.error || 'The agent reported an error.');
        }
        throw new Error(`PulseDB Agent "${app.name}" did not answer within ${Math.round(timeoutMs / 1000)}s.`);
    } finally {
        // Done, failed or given up: results can contain query data and the
        // payload a login, so the row goes now (purgeStaleJobs is the backstop).
        await pool.query(`DELETE FROM ${S}.agent_jobs WHERE id = $1`, [job.id]).catch(() => {});
    }
}

/**
 * Agent long-poll: atomically hand out up to `max` queued jobs, waiting up to
 * `waitMs` for some to arrive. SKIP LOCKED lets several agent processes share
 * one key without double-claiming.
 */
export async function claimJobs(appId, { max = 8, waitMs = 8_000 } = {}) {
    const deadline = Date.now() + Math.min(Math.max(waitMs, 0), 20_000);
    for (;;) {
        const { rows } = await pool.query(
            `UPDATE ${S}.agent_jobs
                SET status = 'running', claimed_at = now()
              WHERE id IN (
                    SELECT id FROM ${S}.agent_jobs
                     WHERE app_id = $1 AND status = 'queued'
                       AND created_at > now() - interval '${JOB_PICKUP_WINDOW}'
                     ORDER BY created_at
                     LIMIT $2
                     FOR UPDATE SKIP LOCKED)
              RETURNING id, target, op, payload`,
            [appId, Math.min(Math.max(max, 1), 32)],
        );
        if (rows.length) return openClaimed(appId, rows);
        if (Date.now() >= deadline) return rows;
        await sleep(CLAIM_POLL_MS);
    }
}

/**
 * Decrypt each claimed job's login for the agent. A job whose password cannot
 * be decrypted (e.g. ENCRYPTION_KEY changed) fails at once rather than
 * reaching the agent without its password.
 */
async function openClaimed(appId, rows) {
    const out = [];
    for (const row of rows) {
        try {
            out.push({ ...row, payload: openPayload(row.payload) });
        } catch (e) {
            // e.message is the decryption failure only; it never contains the secret.
            log('WARN', 'Agent job login could not be decrypted', { appId, jobId: row.id, error: e.message });
            await completeJob(appId, row.id, {
                ok: false,
                error: 'PulseDB could not decrypt the saved password for this connection. Enter the password again.',
            }).catch(() => {});
        }
    }
    return out;
}

/** Record an agent's result. Only the agent that claimed the job can complete it. */
export async function completeJob(appId, jobId, { ok, result, error }) {
    const { rowCount } = await pool.query(
        `UPDATE ${S}.agent_jobs
            SET status = $3, result = $4, error = $5, finished_at = now()
          WHERE id = $1 AND app_id = $2 AND status = 'running'`,
        [
            jobId,
            appId,
            ok ? 'done' : 'error',
            ok ? JSON.stringify(result ?? {}) : null,
            ok ? null : String(error || 'error').slice(0, 2000),
        ],
    );
    return rowCount > 0;
}

/**
 * Backstop for rows runAgentJob could not delete (e.g. its function instance
 * was stopped): anything old, and finished results nobody is waiting for.
 */
export async function purgeStaleJobs() {
    await pool.query(
        `DELETE FROM ${S}.agent_jobs
          WHERE created_at < now() - interval '10 minutes'
             OR finished_at < now() - interval '2 minutes'`,
    );
}

/**
 * Upsert one PulseDB connection per target the agent serves, owned by the user
 * who created the agent's SDK application. Credentials stay on the agent: the
 * connection row stores no password.
 * @returns {Promise<Array<{ target: string, connectionId: number, created: boolean }>>}
 */
/**
 * A user deleted a connection the agent registered: remember the target so the
 * agent's periodic re-registration does not bring it back. Running the agent's
 * setup again clears the list (registration with restoreRemoved).
 */
export async function rememberRemovedTarget(appId, target) {
    if (!pool || !appId || !target) return;
    await pool.query(
        `UPDATE ${S}.sdk_applications
            SET config = jsonb_set(config, '{removedTargets}',
                    (SELECT to_jsonb(array(SELECT DISTINCT x FROM unnest(
                         array(SELECT jsonb_array_elements_text(COALESCE(config->'removedTargets', '[]'::jsonb))) || $2::text
                     ) AS x))))
          WHERE id = $1`,
        [appId, String(target).slice(0, 100)],
    );
}

const configOf = (app) => (typeof app.config === 'string' ? JSON.parse(app.config || '{}') : app.config || {});

export async function registerAgentTargets(app, targets) {
    if (!app.created_by)
        throw Object.assign(new Error('This agent key has no owner; create it from the PulseDB UI.'), { status: 400 });
    const removed = new Set(configOf(app).removedTargets || []);
    const out = [];
    for (const t of targets) {
        const target = String(t.name || '')
            .trim()
            .slice(0, 100);
        if (removed.has(target)) {
            // Deleted by the user: keep it deleted (setup.cmd restores it).
            out.push({ target, connectionId: null, skipped: 'removed in PulseDB' });
            continue;
        }
        const engine = String(t.engine || '').toLowerCase();
        if (!target) throw Object.assign(new Error('Every target needs a name.'), { status: 400 });
        if (!AGENT_ENGINES.has(engine)) {
            throw Object.assign(
                new Error(
                    `Target "${target}": engine "${engine}" is not supported by the agent yet (supported: ${[...AGENT_ENGINES].join(', ')}).`,
                ),
                { status: 400 },
            );
        }
        const host = String(t.host || 'localhost').slice(0, 255);
        const port = Number(t.port) || 1433;
        const database = String(t.database || '').slice(0, 255);

        const updated = await pool.query(
            `UPDATE ${S}.pulsedb_connections
                SET db_type = $3, db_name = $4, host = $5, port = $6
              WHERE agent_app_id = $1 AND agent_target = $2
              RETURNING id`,
            [app.id, target, engine, database, host, port],
        );
        if (updated.rows[0]) {
            out.push({ target, connectionId: updated.rows[0].id, created: false });
            continue;
        }

        // The agent's SDK application was deleted and re-created (ON DELETE SET
        // NULL detached its connections): adopt them rather than duplicating.
        const adopted = await pool.query(
            `UPDATE ${S}.pulsedb_connections
                SET agent_app_id = $1, db_type = $4, db_name = $5, host = $6, port = $7
              WHERE id = (SELECT id FROM ${S}.pulsedb_connections
                           WHERE agent_app_id IS NULL AND agent_target = $2 AND user_id = $3
                           ORDER BY id LIMIT 1)
              RETURNING id`,
            [app.id, target, app.created_by, engine, database, host, port],
        );
        if (adopted.rows[0]) {
            out.push({ target, connectionId: adopted.rows[0].id, created: false });
            continue;
        }

        // New target: the display name must be unique per user.
        let name = target;
        for (let attempt = 1; ; attempt++) {
            try {
                const { rows } = await pool.query(
                    `INSERT INTO ${S}.pulsedb_connections
                        (user_id, name, host, port, db_name, username, password, ssl, db_type, agent_app_id, agent_target)
                     VALUES ($1, $2, $3, $4, $5, '', '', false, $6, $7, $8)
                     RETURNING id`,
                    [app.created_by, name, host, port, database, engine, app.id, target],
                );
                out.push({ target, connectionId: rows[0].id, created: true });
                break;
            } catch (e) {
                if (e.code !== '23505' || attempt >= 20) throw e;
                name = `${target} (agent${attempt > 1 ? ` ${attempt}` : ''})`;
            }
        }
    }
    log('INFO', 'Agent registered targets', { appId: app.id, agent: app.name, targets: out.map((o) => o.target) });
    return out;
}
