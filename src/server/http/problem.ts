/** RFC 9457 error bodies. Codes and statuses are the contract in docs/API.md. */
export const PROBLEMS = {
  bad_request: [400, "Malformed request"],
  unauthenticated: [401, "Not signed in"],
  workspace_expired: [401, "Demo expired"],
  invalid_key: [401, "Invalid project key"],
  forbidden: [403, "Not allowed"],
  ai_not_allowed: [403, "AI use is off"],
  guest_runs_disabled: [403, "Live runs are off"],
  not_found: [404, "Not found"],
  state_conflict: [409, "Conflicts with the current state"],
  already_decided: [409, "Already decided"],
  approval_expired: [409, "Approval expired"],
  payload_changed: [409, "Proposal changed"],
  report_not_ready: [409, "Report not ready"],
  too_large: [413, "Too large"],
  validation: [422, "Invalid input"],
  run_limit_reached: [429, "Run limit reached"],
  daily_limit_reached: [429, "Daily limit reached"],
  storage_full: [429, "Storage limit reached"],
  rate_limited: [429, "Too many requests"],
  internal: [500, "Something went wrong"],
  provider_unavailable: [503, "Service unavailable"],
} as const satisfies Record<string, readonly [number, string]>;

export type ProblemCode = keyof typeof PROBLEMS;
export type FieldError = { field: string; message: string };

type Extra = {
  errors?: FieldError[];
  /** Current state of the object, for 409 replies. */
  current?: unknown;
  retryAfterSeconds?: number;
};

export class ProblemError extends Error {
  constructor(
    readonly code: ProblemCode,
    readonly detail: string,
    readonly extra: Extra = {},
  ) {
    super(detail);
    this.name = "ProblemError";
  }
}

export function problem(code: ProblemCode, detail: string, extra: Extra = {}): Response {
  const [status, title] = PROBLEMS[code];
  const headers = new Headers({ "content-type": "application/problem+json", "cache-control": "no-store" });
  if (extra.retryAfterSeconds !== undefined) headers.set("retry-after", String(extra.retryAfterSeconds));
  const body = {
    type: `urn:opspilot:problem:${code}`,
    title,
    status,
    code,
    detail,
    ...(extra.errors && { errors: extra.errors }),
    ...(extra.current !== undefined && { current: extra.current }),
  };
  return new Response(JSON.stringify(body), { status, headers });
}

/**
 * Wraps a route handler so that every failure leaves as problem details without internals,
 * and no reply is stored by a shared cache unless the handler says otherwise.
 */
export function route<Args extends unknown[]>(handler: (...args: Args) => Promise<Response>) {
  return async (...args: Args): Promise<Response> => {
    try {
      const reply = await handler(...args);
      if (reply.headers.has("cache-control")) return reply;
      const headers = new Headers(reply.headers);
      headers.set("cache-control", "private, no-store");
      return new Response(reply.body, { status: reply.status, statusText: reply.statusText, headers });
    } catch (error) {
      if (error instanceof ProblemError) return problem(error.code, error.detail, error.extra);
      console.error(JSON.stringify({ level: "error", event: "unhandled_route_error", error: describe(error) }));
      return problem("internal", "Something went wrong. Try again.");
    }
  };
}

/** Name, code and missing setting only: messages can contain connection details or user data. */
export function describe(error: unknown) {
  if (!(error instanceof Error)) return { name: "Unknown" };
  const { code, setting } = error as { code?: unknown; setting?: unknown };
  return {
    name: error.name,
    ...(typeof code === "string" && { code }),
    ...(typeof setting === "string" && { setting }),
  };
}
