/**
 * tests/ssoRoleScope.test.ts
 * ──────────────────────────
 * SSO must not reach outside the workspace that configured it:
 *
 *   - SAML JIT provisioning wrote the IdP-derived workspace role into the
 *     platform-wide users.role, so a workspace IdP's 'pulsedb-admin' group
 *     created a platform admin.
 *   - A SCIM token for workspace A set the global users.status, suspending a
 *     user who also belongs to other workspaces (or a platform admin) everywhere.
 *
 * db.js's query is stubbed; no database is touched.
 * Run: npx tsx --test tests/ssoRoleScope.test.ts
 */
import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import express from 'express';
import request from 'supertest';

import { __setQueryForTests } from '../db.js';
import { provisionUserFromAssertion } from '../services/samlService.js';
import scimRoutes from '../routes/scimRoutes.js';

let restore: (() => void) | null = null;
afterEach(() => { restore?.(); restore = null; });

describe('SAML JIT provisioning', () => {
    it("an assertion with groups ['pulsedb-admin'] creates a platform viewer who is a workspace admin", async () => {
        const calls: Array<{ sql: string; params: any[] }> = [];
        restore = __setQueryForTests(async (text: string, params: any[] = []) => {
            const sql = text.replace(/\s+/g, ' ').trim();
            calls.push({ sql, params });
            if (sql.includes('FROM pgmonitoringtool.saml_configs')) return { rows: [{ default_role: 'viewer', attribute_mapping: {} }] };
            if (sql.startsWith('SELECT id FROM pgmonitoringtool.users')) return { rows: [] };
            if (sql.startsWith('INSERT INTO pgmonitoringtool.users')) return { rows: [{ id: 50 }] };
            return { rows: [] };
        });

        const out = await provisionUserFromAssertion(4, { email: 'new@idp.example', groups: ['pulsedb-admin'] });
        assert.equal(out.role, 'admin', 'the workspace role still comes from the IdP');

        const userInsert = calls.find((c) => c.sql.startsWith('INSERT INTO pgmonitoringtool.users'))!;
        assert.match(userInsert.sql, /VALUES \(\$1, \$2, \$3, 'viewer', 'active', now\(\)\)/);
        assert.equal(userInsert.params.includes('admin'), false);

        const member = calls.find((c) => c.sql.startsWith('INSERT INTO pgmonitoringtool.workspace_members'))!;
        assert.deepEqual(member.params, [4, 50, 'admin']);
    });
});

describe('SCIM deactivation stays inside the token\'s workspace', () => {
    const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');

    // Workspace 1's token. User 99 is in workspaces 1 and 2; user 98 is in
    // workspace 1 only; user 97 is in workspace 1 only but is a platform admin.
    function install() {
        const users = [
            { id: 99, email: 'shared@x', username: 'shared', status: 'active', role: 'viewer', created_at: new Date() },
            { id: 98, email: 'solo@x', username: 'solo', status: 'active', role: 'viewer', created_at: new Date() },
            { id: 97, email: 'boss@x', username: 'boss', status: 'active', role: 'super_admin', created_at: new Date() },
        ];
        const members = [
            { workspace_id: 1, user_id: 99 },
            { workspace_id: 2, user_id: 99 },
            { workspace_id: 1, user_id: 98 },
            { workspace_id: 1, user_id: 97 },
        ];
        restore = __setQueryForTests(async (text: string, params: any[] = []) => {
            const sql = text.replace(/\s+/g, ' ').trim().toLowerCase();
            if (sql.startsWith('select workspace_id, expires_at from pgmonitoringtool.scim_tokens')) {
                return { rows: params[0] === sha('tok-ws1') ? [{ workspace_id: 1, expires_at: null }] : [] };
            }
            if (sql.startsWith('update pgmonitoringtool.scim_tokens')) return { rows: [] };
            if (sql.startsWith('select u.id, u.email, u.username, u.status, wm.role')) {
                const [ws, id] = params;
                const u = users.find((x) => x.id === Number(id));
                return { rows: u && members.some((m) => m.workspace_id === ws && m.user_id === u.id) ? [{ ...u, role: 'viewer' }] : [] };
            }
            if (sql.startsWith('update pgmonitoringtool.users u set status')) {
                // Mirror the SQL: a member of this workspace only, and no platform admin role.
                assert.ok(sql.includes('not exists'), 'status UPDATE must guard against other workspaces');
                assert.ok(sql.includes("not in ('admin', 'super_admin', 'superadmin')"), 'status UPDATE must skip platform admins');
                const [id, status, ws] = params;
                const u = users.find((x) => x.id === id);
                const member = members.some((m) => m.workspace_id === ws && m.user_id === id);
                const elsewhere = members.some((m) => m.workspace_id !== ws && m.user_id === id);
                if (!u || !member || elsewhere || ['admin', 'super_admin', 'superadmin'].includes(u.role)) return { rows: [] };
                u.status = status;
                return { rows: [{ ...u }] };
            }
            if (sql.startsWith('delete from pgmonitoringtool.workspace_members')) {
                const [ws, id] = params;
                const i = members.findIndex((m) => m.workspace_id === ws && m.user_id === id);
                if (i >= 0) members.splice(i, 1);
                return { rows: [], rowCount: i >= 0 ? 1 : 0 };
            }
            throw new Error(`unhandled SQL: ${sql.slice(0, 120)}`);
        });
        return { users, members };
    }

    const app = () => {
        const a = express();
        a.use(express.json({ type: () => true }));
        a.use(scimRoutes(null));
        return a;
    };
    const deactivate = (id: number) =>
        request(app())
            .patch(`/scim/v2/Users/${id}`)
            .set('authorization', 'Bearer tok-ws1')
            .send({ schemas: ['urn:ietf:params:scim:api:messages:2.0:PatchOp'], Operations: [{ op: 'replace', path: 'active', value: false }] });

    it('a user in workspaces 1 and 2 keeps status active; only the workspace 1 membership goes', async () => {
        const { users, members } = install();
        const res = await deactivate(99);
        assert.equal(res.status, 200);
        assert.equal(res.body.active, false);
        assert.equal(users.find((u) => u.id === 99)!.status, 'active');
        assert.equal(members.some((m) => m.workspace_id === 1 && m.user_id === 99), false);
        assert.equal(members.some((m) => m.workspace_id === 2 && m.user_id === 99), true);
    });

    it('a platform super_admin is not suspended platform-wide', async () => {
        const { users } = install();
        const res = await deactivate(97);
        assert.equal(res.status, 200);
        assert.equal(users.find((u) => u.id === 97)!.status, 'active');
    });

    it('a user who belongs to workspace 1 alone is still suspended', async () => {
        const { users } = install();
        const res = await deactivate(98);
        assert.equal(res.status, 200);
        assert.equal(users.find((u) => u.id === 98)!.status, 'suspended');
    });
});
