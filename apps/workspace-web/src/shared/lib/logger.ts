// App logger. `debug`/`info` are no-ops in production builds (gated on import.meta.env.DEV); `warn`/
// `error` always emit so real problems still surface in prod. The single place `console` is allowed.
const DEV = import.meta.env.DEV

export const log = {
  debug: (...args: unknown[]) => { if (DEV) console.debug(...args) },
  info: (...args: unknown[]) => { if (DEV) console.info(...args) },
  warn: (...args: unknown[]) => console.warn(...args),
  error: (...args: unknown[]) => console.error(...args),
}
