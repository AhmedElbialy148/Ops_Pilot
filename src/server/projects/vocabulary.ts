// Shared with the browser. The database has the same limits.

/** Days that the logs of a connected app are kept. */
export const RETENTION = { min: 1, max: 30, usual: 7 };
/** Errors that open an incident. */
export const THRESHOLD = { min: 1, max: 1_000 };
/** Minutes within which they have to arrive. */
export const WINDOW = { min: 1, max: 60 };
