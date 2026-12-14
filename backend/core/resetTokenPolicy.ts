// @ts-nocheck — matches the surrounding core modules; typed modules are opt-in.

/**
 * Put the password-reset token in the forgot-password response? Only for local
 * development, when PULSEDB_DEV_RESET_TOKENS=1 is set, and never in production
 * or on Vercel. Without this opt-in the token only reaches the user by email.
 *
 * It used to depend on NODE_ENV alone, so a server without NODE_ENV=production
 * (the .env.example says "development") handed a reset token for any account,
 * admin included, to anyone who asked.
 */
export function exposeResetTokenForDev(env = process.env) {
    return env.PULSEDB_DEV_RESET_TOKENS === '1' && env.NODE_ENV !== 'production' && env.VERCEL !== '1';
}
