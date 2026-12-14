// @ts-nocheck
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { assertReadOnly } from '../../agent/readOnlyGuard.mjs';
import { QUERIES, PULSE } from '../services/sqlServerQueries.js';
import { getAdapter } from '../services/dbAdapters/index.js';

const allowed = (sql) => {
    try {
        assertReadOnly(sql);
        return true;
    } catch {
        return false;
    }
};

test('agent guard blocks writes hidden behind [names], "names", comments and pass-through queries', () => {
    for (const sql of [
        'DROP TABLE t',
        'SELECT 1 AS [x--]; DROP TABLE t',
        "SELECT [a'b] FROM t; DROP TABLE t; SELECT 'x'",
        'SELECT 1 AS "x--"; DELETE FROM t',
        'SELECT 1 AS [a]]--]; DROP TABLE t',
        "SELECT * FROM OPENQUERY(LINKED, 'DELETE FROM t')",
        'SELECT NEXT VALUE FOR dbo.seq',
        'SELECT 1 /* outer /* inner */ still a comment */ ; TRUNCATE TABLE t',
        'SELECT 1 DROP TABLE t', // no semicolon: still one batch with a DROP in it
        'SELECT * INTO copy FROM t',
        'WITH c AS (SELECT 1 AS a) DELETE FROM t',
        "EXEC sp_configure 'show advanced options', 1",
        'SELECT 1; WAITFOR DELAY 1',
    ]) {
        assert.equal(allowed(sql), false, sql);
    }
});

test('agent guard refuses SQL whose quotes, brackets or comments never close', () => {
    for (const sql of ["SELECT 'abc", 'SELECT [abc', 'SELECT "abc', 'SELECT 1 /* open']) {
        assert.equal(allowed(sql), false, sql);
    }
});

test('agent guard still allows ordinary reads, with keywords inside values and names', () => {
    for (const sql of [
        'SELECT name FROM sys.databases',
        "SELECT 'DROP TABLE t; --' AS s",
        'SELECT [DELETE], [x--y] FROM [dbo].[Insert Log]',
        "SELECT N'it''s' AS a -- DROP in a comment\n, 2 AS b",
        'SELECT 1 /* a /* nested */ comment */ AS a',
        'WITH a AS (SELECT 1 AS x) SELECT x FROM a',
        "SET NOCOUNT ON; DECLARE @t TABLE (d datetime, p nvarchar(50), t nvarchar(max)); INSERT INTO @t EXEC xp_readerrorlog 0, 1, N'Login failed'; SELECT * FROM @t",
    ]) {
        assert.equal(allowed(sql), true, sql);
    }
});

test('agent guard allows every query the SQL Server screens send', () => {
    const blocked = [];
    for (const [view, panels] of Object.entries({ ...QUERIES, pulse: PULSE })) {
        for (const [panel, sql] of Object.entries(panels)) if (!allowed(sql)) blocked.push(`${view}.${panel}`);
    }
    assert.deepEqual(blocked, []);
});

test('agent guard allows every query the SQL Server adapter sends', async () => {
    const adapter = getAdapter('mssql', {});
    const sent = [];
    adapter.query = async (sql) => (sent.push(sql), { rows: [] });
    adapter.connected = true;
    for (const m of [
        'getSchemas',
        'getOverviewStats',
        'getPerformanceStats',
        'getTableStats',
        'getFragmentation',
        'getIndexStats',
        'getActiveConnections',
        'getLockInfo',
        'getReplicationStatus',
        'getDatabaseList',
        'getServerVersion',
        'getKeyMetrics',
        'getWaitEvents',
    ]) {
        await adapter[m]?.().catch(() => undefined);
    }
    assert.ok(sent.length >= 10, `captured ${sent.length} adapter queries`);
    const blocked = sent.filter((sql) => !allowed(sql)).map((sql) => sql.replace(/\s+/g, ' ').trim().slice(0, 80));
    assert.deepEqual(blocked, []);
});
