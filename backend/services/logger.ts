// @ts-nocheck — legacy JS migrated 2026-06-10; remove after typing this module (see docs/TS_MIGRATION.md)
/**
 * services/logger.js
 * Central structured logger (pino).
 *
 * Exposes:
 *   - logger:      the pino instance (child loggers via logger.child())
 *   - log():       backward-compatible (level, message, meta) helper that
 *                  matches the legacy hand-rolled JSON logger's signature,
 *                  so existing call sites keep working unchanged.
 *   - httpLogger(): pino-http middleware for request logging.
 *
 * Falls back to a console-based shim if pino is not installed, so the
 * server never fails to boot because of the logger.
 */

let pino = null;
let pinoHttp = null;
try {
    pino = (await import('pino')).default;
    pinoHttp = (await import('pino-http')).default;
} catch {
    /* optional — falls back to console shim below */
}

const LEVEL = (process.env.LOG_LEVEL || 'info').toLowerCase();

// Request headers that carry a credential. pino-http logs every request header,
// and the PulseDB Agent long-polls with its key (x-sdk-key) every few seconds:
// anyone who could read the logs could claim its jobs, relayed passwords
// included. Only authorization and cookie used to be hidden.
export const SECRET_HEADERS = [
    'authorization',
    'proxy-authorization',
    'cookie',
    'x-api-key',
    'x-sdk-key',
    'x-pulsedb-ingest-token',
    'x-cron-secret',
    'x-csrf-token',
    'x-gitlab-token',
    'x-hub-signature-256',
    'x-slack-signature',
];

export const REDACT = {
    paths: [
        'password',
        '*.password',
        ...SECRET_HEADERS.map((h) => `req.headers["${h}"]`),
        // The login response sets the session cookie (a JWT).
        'res.headers["set-cookie"]',
        'token',
        '*.token',
        'connectionString',
        '*.connectionString',
    ],
    censor: '[REDACTED]',
};

/** A pino logger with PulseDB's settings. `destination` is for tests; stdout otherwise. */
export function createLogger(destination = undefined) {
    const options = {
        level: LEVEL,
        base: { service: 'pulsedb-backend' },
        timestamp: pino.stdTimeFunctions.isoTime,
        redact: REDACT,
    };
    return destination ? pino(options, destination) : pino(options);
}

export const logger = pino
    ? createLogger()
    : {
          // console shim with the same call shape
          info: (o, m) => console.log(JSON.stringify({ level: 'INFO', msg: m ?? o, ...(m ? o : {}) })),
          warn: (o, m) => console.warn(JSON.stringify({ level: 'WARN', msg: m ?? o, ...(m ? o : {}) })),
          error: (o, m) => console.error(JSON.stringify({ level: 'ERROR', msg: m ?? o, ...(m ? o : {}) })),
          debug: () => {},
          child: () => logger,
      };

/**
 * Legacy-compatible helper: log('ERROR', 'message', { meta })
 */
export function log(level, message, meta = {}) {
    const lvl = String(level || 'INFO').toUpperCase();
    if (lvl === 'ERROR') logger.error(meta, message);
    else if (lvl === 'WARN') logger.warn(meta, message);
    else if (lvl === 'DEBUG') logger.debug(meta, message);
    else logger.info(meta, message);
}

/**
 * pino-http request-logging middleware. No-op middleware when pino-http
 * is unavailable. `instance` is for tests; the server logs through `logger`.
 */
export function httpLogger(instance = logger) {
    if (!pinoHttp) return (_req, _res, next) => next();
    return pinoHttp({
        logger: instance,
        autoLogging: {
            ignore: (req) => req.url === '/health' || req.url === '/api/health',
        },
        customLogLevel: (_req, res, err) => {
            if (err || res.statusCode >= 500) return 'error';
            if (res.statusCode >= 400) return 'warn';
            return 'info';
        },
    });
}

export default logger;
