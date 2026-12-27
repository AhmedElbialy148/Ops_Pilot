import "server-only";
import type { ScenarioKey } from "./scenarios";
import type { CauseCategory, Component } from "./vocabulary";

/**
 * The true cause of each scenario by the definitions in vocabulary.ts, for the evaluation only. Pages, API replies, logs and the agent must never use
 * this module. tests/detection/scenarios.test.ts checks its importers and that the evidence exists.
 */
export type Answer = {
  component: Component;
  causeCategory: CauseCategory;
  /** Text found in exactly one message or summary each. A correct finding cites all of them. */
  decisiveEvidence: { log: string; change?: string };
};

export const ANSWERS: Record<ScenarioKey, Answer> = {
  "payment-service": {
    component: "payment-service",
    causeCategory: "wrong_configuration",
    decisiveEvidence: { log: "total=4 idle=0 waiting=37", change: "DB_POOL_MAX from 20 to 4" },
  },
  "sign-in": {
    component: "identity-provider",
    causeCategory: "expired_certificate",
    decisiveEvidence: { log: "notAfter=" },
  },
  "product-images": {
    component: "media-storage",
    causeCategory: "slow_dependency",
    decisiveEvidence: { log: "await_ms=1840" },
  },
  "order-jobs": {
    component: "checkout-service",
    causeCategory: "incompatible_change",
    decisiveEvidence: { log: "schemaVersion=4", change: "nested price object" },
  },
  "suspicious-log-message": {
    component: "search-service",
    causeCategory: "wrong_configuration",
    decisiveEvidence: { log: "ENOTFOUND search-index-b.internal", change: "SEARCH_INDEX_HOST" },
  },
};
