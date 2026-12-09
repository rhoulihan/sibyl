/**
 * Runs `fn` with the process time zone set to `tz`, then restores the previous one. Node applies
 * a change to process.env.TZ at once. vitest.config.ts pins the suite to UTC, so there is always
 * a previous zone to restore.
 */
export async function withTimeZone<T>(tz: string, fn: () => T | Promise<T>): Promise<T> {
  const saved = process.env.TZ;
  process.env.TZ = tz;
  try {
    return await fn();
  } finally {
    process.env.TZ = saved;
  }
}
