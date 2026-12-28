// Sends an app's logs and change records to OpsPilot. One file without dependencies, for Node.js 18 or later: copy it
// into your app. The guide is docs/guides/connect-an-app.md.
//
//   import { createLogSender } from "./opspilot.mjs";
//   const logs = createLogSender({ service: "web" });
//   logs.error("Payment failed", { orderId: 42 });
//
// It must never harm the app that uses it. Logging only adds to a list in memory. Nothing here throws, waits for
// OpsPilot or keeps the process alive, and when OpsPilot cannot be reached the list stops growing.
import { randomUUID } from "node:crypto";

// Limits of OpsPilot. One log above them would make it refuse the whole batch.
const MAX_BATCH = 500;
const MAX_BATCH_BYTES = 900_000;
const MAX_MESSAGE = 8_000;
const MAX_ATTRIBUTE_BYTES = 4_096;
const MAX_ATTRIBUTE_DEPTH = 20;

/** OpsPilot takes 60 requests a minute. A busy app sends larger batches, not more of them. */
const GAP_MS = 1_100;
const FIRST_PAUSE_MS = 1_000;
const LONGEST_PAUSE_MS = 60_000;
/** Also for a Retry-After that asks for more, so that the app notices within the hour when it may send again. */
const LONGEST_WAIT_MS = 60 * 60_000;

/**
 * @typedef {object} Options
 * @property {string} service Name of the app or of its part. OpsPilot counts errors for each service.
 * @property {string} [url] Address of OpsPilot. OPSPILOT_URL unless given.
 * @property {string} [key] The project key. OPSPILOT_KEY unless given. Never write it into the code.
 * @property {number} [batchSize] Send without waiting for the interval once there are this many logs (100).
 * @property {number} [intervalMs] Send at the latest after this time (2 seconds).
 * @property {number} [maxUnsent] Logs kept in memory while OpsPilot cannot be reached (1,000). The oldest are dropped first.
 * @property {number} [timeoutMs] How long one request may take (5 seconds).
 * @property {(problem: string) => void} [onProblem] Told when sending starts to fail. Prints a warning unless given.
 */

/** @param {Options} options */
export function createLogSender({
  service, url = process.env.OPSPILOT_URL, key = process.env.OPSPILOT_KEY, batchSize = 100, intervalMs = 2_000,
  maxUnsent = 1_000, timeoutMs = 5_000, onProblem = (problem) => console.warn(`[opspilot] ${problem}`),
}) {
  const target = endpoint(url, "logs");
  const size = Math.max(1, Math.min(batchSize, maxUnsent));
  /** Logs as JSON, the oldest first. @type {string[]} */
  let waiting = [];
  /** Keeps its ID until OpsPilot has answered, so that a batch sent again is not stored twice. @type {{ id: string, logs: string[] } | null} */
  let batch = null;
  /** The request under way. @type {Promise<boolean> | null} */
  let sending = null;
  /** @type {AbortController | null} */
  let request = null;
  /** @type {NodeJS.Timeout | undefined} */
  let timer;
  let lastStart = 0;
  let failures = 0;
  let pausedUntil = 0;
  let dropped = 0;
  let lastProblem = "";

  const report = (/** @type {string} */ problem) => {
    if (problem === lastProblem) return;
    lastProblem = problem;
    if (!problem) return;
    try {
      onProblem(problem);
    } catch {
      // A broken handler must not break the app.
    }
  };
  if (!target || !key) {
    report("Logs are not sent: set OPSPILOT_KEY, and OPSPILOT_URL to an https address.");
  }

  const unsent = () => waiting.length + (batch?.logs.length ?? 0);

  function add(/** @type {string} */ level, /** @type {unknown} */ message, /** @type {unknown} */ attributes) {
    if (!target || !key) return;
    try {
      waiting.push(toLog(service, level, message, attributes));
      while (unsent() > maxUnsent) {
        // The batch holds the oldest logs, but one that is on its way may have arrived already.
        if (batch && !sending) {
          batch.logs.shift();
          if (batch.logs.length === 0) batch = null;
        } else if (waiting.shift() === undefined) break;
        dropped++;
      }
      if (waiting.length >= size) schedule(0);
      else schedule(intervalMs);
    } catch {
      dropped++;
    }
  }

  /** @returns {(message: unknown, attributes?: object) => void} */
  const at = (/** @type {string} */ level) => (message, attributes) => add(level, message, attributes);

  function schedule(/** @type {number} */ delay) {
    if (sending) return;
    const wait = Math.max(delay, pausedUntil - Date.now(), lastStart + GAP_MS - Date.now(), 0);
    // An earlier time replaces a later one, never the other way round. Otherwise steady logging would put it off for ever.
    if (timer && delay > 0) return;
    clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void sendNext(timeoutMs);
    }, wait);
    // Does not keep a finished app running. close() sends what is left.
    timer.unref?.();
  }

  /** Sends one batch. True when it is done with, false when it has to be sent again. */
  function sendNext(/** @type {number} */ limitMs) {
    sending ??= attempt(limitMs).catch(() => false).finally(() => {
      sending = null;
      if (unsent() > 0) schedule(failures > 0 || waiting.length >= size ? 0 : intervalMs);
    });
    return sending;
  }

  async function attempt(/** @type {number} */ limitMs) {
    batch ??= takeBatch(waiting);
    if (!batch) return true;
    lastStart = Date.now();
    request = new AbortController();
    const answer = await post(target, key, `{"batchId":${JSON.stringify(batch.id)},"logs":[${batch.logs.join(",")}]}`, limitMs, request);
    if (answer.ok) {
      batch = null;
      failures = 0;
      pausedUntil = 0;
      report("");
      return true;
    }
    if (answer.final) {
      // OpsPilot understood the batch and does not want it. Sending it again cannot help, and would hold up the rest.
      dropped += batch.logs.length;
      batch = null;
      report(`A batch of logs was refused: ${answer.problem}`);
      return true;
    }
    failures++;
    // A different pause for each app, so that they do not all come back at the same moment.
    const pause = Math.min(FIRST_PAUSE_MS * 2 ** (failures - 1), LONGEST_PAUSE_MS) * (0.5 + Math.random() / 2);
    pausedUntil = Date.now() + Math.min(Math.max(pause, answer.retryAfterMs), LONGEST_WAIT_MS);
    report(`Logs cannot be sent and are kept for now: ${answer.problem}`);
    return false;
  }

  /**
   * Sends everything that waits. Call it before a serverless function ends, because nothing runs afterwards. Gives up at the
   * first failure or after `limitMs`. Resolves with whether everything was sent, and never rejects.
   */
  async function flush(limitMs = 3_000) {
    const end = Date.now() + limitMs;
    // The request that is under way may have been given more time than there is.
    const stop = setTimeout(() => request?.abort(), limitMs);
    try {
      if (sending && !(await sending)) return false;
      // OpsPilot asked for a pause, or did not answer a moment ago.
      if (Date.now() < pausedUntil) return unsent() === 0;
      while (unsent() > 0) {
        const left = end - Date.now();
        if (left <= 0 || !(await sendNext(Math.min(left, timeoutMs)))) return false;
      }
      return true;
    } finally {
      clearTimeout(stop);
    }
  }

  return {
    debug: at("debug"),
    info: at("info"),
    warn: at("warn"),
    error: at("error"),
    /** For an error after which the app cannot go on. OpsPilot calls the incident critical. */
    fatal: at("fatal"),
    flush,
    /** Before the process ends: a flush that ignores a pause, because there is no later. */
    close: (limitMs = 3_000) => {
      pausedUntil = 0;
      return flush(limitMs);
    },
    /** Logs in memory, and logs lost so far. */
    get stats() {
      return { unsent: unsent(), dropped };
    },
  };
}

/**
 * Tells OpsPilot about a deployment or another change, so that it is listed next to the failures that follow. For scripts:
 * tries three times, never throws, and resolves with whether it was saved.
 * @param {{ service: string, kind: "deploy" | "config" | "migration" | "other", reference: string, summary: string, link?: string,
 *   url?: string, key?: string, timeoutMs?: number, onProblem?: (problem: string) => void }} change
 *   `reference` is a version or commit. `link` must be an https address.
 */
export async function sendChange({
  service, kind, reference, summary, link, url = process.env.OPSPILOT_URL, key = process.env.OPSPILOT_KEY, timeoutMs = 5_000,
  onProblem = (problem) => console.warn(`[opspilot] ${problem}`),
}) {
  const target = endpoint(url, "changes");
  if (!target || !key) {
    onProblem("The change was not sent: set OPSPILOT_KEY, and OPSPILOT_URL to an https address.");
    return false;
  }
  const body = JSON.stringify({
    batchId: randomUUID(),
    changes: [{ timestamp: new Date().toISOString(), service, kind, reference, summary, ...(link && { url: link }) }],
  });
  for (let tries = 1; ; tries++) {
    const answer = await post(target, key, body, timeoutMs, new AbortController());
    if (answer.ok) return true;
    if (answer.final || tries === 3) {
      onProblem(`The change was not saved: ${answer.problem}`);
      return false;
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(Math.max(1_000 * tries, answer.retryAfterMs), 20_000)));
  }
}

/** Null unless the key is safe on the way there: https, or this computer. */
function endpoint(/** @type {string | undefined} */ url, /** @type {string} */ name) {
  try {
    const target = new URL(`/api/ingest/v1/${name}`, url);
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(target.hostname);
    return target.protocol === "https:" || (target.protocol === "http:" && local) ? target.href : null;
  } catch {
    return null;
  }
}

async function post(/** @type {any} */ target, /** @type {any} */ key, /** @type {string} */ body, /** @type {number} */ timeoutMs, /** @type {AbortController} */ request) {
  const timer = setTimeout(() => request.abort(), timeoutMs);
  try {
    const reply = await fetch(target, {
      method: "POST", body, signal: request.signal,
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      // The key must not follow to another address.
      redirect: "error",
    });
    // Read in any case, so that the connection can be used again.
    const text = await reply.text();
    if (reply.ok) return { ok: true, final: true, problem: "", retryAfterMs: 0 };
    return {
      ok: false,
      // Not final: a wrong key, which can be replaced, too many requests, and failures of OpsPilot itself.
      final: [400, 413, 422].includes(reply.status),
      problem: `${reply.status} ${detailOf(text)}`.trim(),
      retryAfterMs: (Number(reply.headers.get("retry-after")) || 0) * 1_000,
    };
  } catch (error) {
    const problem = request.signal.aborted ? "OpsPilot did not answer in time." : "OpsPilot cannot be reached.";
    return { ok: false, final: false, problem, retryAfterMs: 0, error };
  } finally {
    clearTimeout(timer);
  }
}

function detailOf(/** @type {string} */ text) {
  try {
    return String(JSON.parse(text).detail ?? "");
  } catch {
    return "";
  }
}

/** The next logs that fit into one request, taken out of `waiting`. */
function takeBatch(/** @type {string[]} */ waiting) {
  if (waiting.length === 0) return null;
  let bytes = 0;
  let count = 0;
  while (count < waiting.length && count < MAX_BATCH) {
    bytes += Buffer.byteLength(waiting[count] ?? "") + 1;
    if (count > 0 && bytes > MAX_BATCH_BYTES) break;
    count++;
  }
  return { id: randomUUID(), logs: waiting.splice(0, count) };
}

/** As JSON at once, so that later changes of an object do not matter. */
function toLog(/** @type {string} */ service, /** @type {string} */ level, /** @type {unknown} */ message, /** @type {unknown} */ attributes) {
  const text = message instanceof Error ? (message.stack ?? message.message) : String(message);
  return JSON.stringify({
    timestamp: new Date().toISOString(), level, service: String(service || "app").slice(0, 100),
    message: text.slice(0, MAX_MESSAGE) || "(no message)", ...withAttributes(attributes),
  });
}

function withAttributes(/** @type {unknown} */ attributes) {
  if (attributes === null || typeof attributes !== "object" || Array.isArray(attributes)) return {};
  try {
    const json = JSON.stringify(attributes);
    if (Buffer.byteLength(json) > MAX_ATTRIBUTE_BYTES) return { attributes: { omitted: "larger than 4 KB" } };
    const plain = JSON.parse(json);
    if (plain === null || typeof plain !== "object" || Array.isArray(plain)) return {};
    return { attributes: fitsDepth(plain, MAX_ATTRIBUTE_DEPTH) ? plain : { omitted: "nested too deeply" } };
  } catch {
    return { attributes: { omitted: "cannot be written as JSON" } };
  }
}

/** @returns {boolean} */
function fitsDepth(/** @type {unknown} */ value, /** @type {number} */ levels) {
  if (value === null || typeof value !== "object") return true;
  return levels > 0 && Object.values(value).every((inner) => fitsDepth(inner, levels - 1));
}
