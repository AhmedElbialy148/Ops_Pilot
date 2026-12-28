// The browser uses these too, so this file must not import server code.

export const APPROVAL_STATUSES = ["pending", "approved", "denied", "expired", "cancelled"] as const;
export type ApprovalStatus = (typeof APPROVAL_STATUSES)[number];

/** Characters of a reason, after trimming. */
export const MIN_REASON = 3;
export const MAX_REASON = 500;
