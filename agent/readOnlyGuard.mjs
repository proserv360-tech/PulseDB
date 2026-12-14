/** Read-only guard for the PulseDB Agent (see pulsedb-agent.mjs). */

// Read-only guard: monitoring and SELECT/WITH console queries only, unless the
// config sets "allowWrites": true.
//
// The SQL is first read the way SQL Server reads it (mask()): string literals,
// [bracketed] and "quoted" names and comments are replaced, so a keyword inside
// a value does not trip the check, and, just as important, a quote or "--"
// inside a name cannot hide real code from it. An earlier version blanked
// strings and comments with regular expressions, which did not know about
// [names]: "SELECT 1 AS [x--]; DROP TABLE t" looked like a comment to it.
//
// Besides SELECT/WITH, a batch may read the SQL Server error log into a table
// variable (how PulseDB lists failed logins): SET NOCOUNT ON, DECLARE @t TABLE,
// and INSERT INTO @t EXEC xp_readerrorlog/sp_readerrorlog. Table variables live
// only for the batch, so nothing in the database changes.
const WRITE_KEYWORDS =
    /\b(INSERT|UPDATE|DELETE|MERGE|DROP|ALTER|CREATE|TRUNCATE|EXEC|EXECUTE|GRANT|REVOKE|DENY|BACKUP|RESTORE|SHUTDOWN|KILL|DBCC|BULK|INTO|OPENROWSET|OPENDATASOURCE|OPENQUERY|RECONFIGURE|WRITETEXT|UPDATETEXT|CHECKPOINT|SETUSER)\b|\bNEXT\s+VALUE\s+FOR\b/i;
const SAFE_STATEMENTS = [
    /^SET\s+NOCOUNT\s+(ON|OFF)$/i,
    /^DECLARE\s+@\w+\s+TABLE\s*\([^;]*\)$/i,
    /^INSERT\s+INTO\s+@\w+\s+EXEC(UTE)?\s+(sys\.)?(xp|sp)_readerrorlog(\s+[\w'\s,]*)?$/i,
];

const BLOCKED =
    'Blocked by the PulseDB Agent: only SELECT/WITH queries are allowed. Set "allowWrites": true in agent.config.json to permit changes.';

/**
 * Replace every string literal with '', every [name] or "name" with the plain
 * word x, and every comment with a space. Throws on anything left open: an
 * unterminated quote, bracket or comment means the guard and SQL Server could
 * disagree about where code ends.
 */
export function mask(sqlText) {
    const s = String(sqlText);
    let out = '';
    let i = 0;
    const closeQuoted = (q) => {
        // From just after an opening quote to just after its closing one; a
        // doubled closing character ('' ]] "") is an escaped one.
        for (;;) {
            const j = s.indexOf(q, i);
            if (j < 0) throw new Error(BLOCKED);
            if (s[j + 1] === q) {
                i = j + 2;
                continue;
            }
            i = j + 1;
            return;
        }
    };
    while (i < s.length) {
        const c = s[i];
        if (c === "'") {
            i++;
            closeQuoted("'");
            out += "''";
        } else if (c === '[') {
            i++;
            closeQuoted(']');
            out += 'x';
        } else if (c === '"') {
            i++;
            closeQuoted('"');
            out += 'x';
        } else if (c === '-' && s[i + 1] === '-') {
            const nl = s.indexOf('\n', i);
            i = nl < 0 ? s.length : nl;
            out += ' ';
        } else if (c === '/' && s[i + 1] === '*') {
            // T-SQL block comments nest.
            let depth = 1;
            i += 2;
            while (depth > 0) {
                if (i >= s.length) throw new Error(BLOCKED);
                if (s[i] === '/' && s[i + 1] === '*') {
                    depth++;
                    i += 2;
                } else if (s[i] === '*' && s[i + 1] === '/') {
                    depth--;
                    i += 2;
                } else i++;
            }
            out += ' ';
        } else {
            out += c;
            i++;
        }
    }
    return out;
}

export function assertReadOnly(sqlText) {
    const statements = mask(sqlText)
        .split(';')
        .map((s) => s.replace(/\s+/g, ' ').trim())
        .filter(Boolean);
    const ok =
        statements.length > 0 &&
        statements.every((st) => {
            if (SAFE_STATEMENTS.some((re) => re.test(st))) {
                return !/^DECLARE/i.test(st) || !WRITE_KEYWORDS.test(st);
            }
            const first = st.split(' ')[0].toUpperCase();
            return ['SELECT', 'WITH'].includes(first) && !WRITE_KEYWORDS.test(st);
        });
    if (!ok) throw new Error(BLOCKED);
}
