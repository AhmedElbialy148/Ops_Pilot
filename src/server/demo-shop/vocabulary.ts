import "server-only";

// The fixed lists that a finding chooses from, with the text that explains them to the agent. They describe what can
// go wrong in general, not what did.

export const COMPONENT_MEANING = "The part of the system where the fix would be made, even if another part shows the errors.";

export const COMPONENTS = [
  "payment-service",
  "payment-database",
  "payment-provider",
  "auth-service",
  "identity-provider",
  "media-service",
  "media-storage",
  "order-worker",
  "checkout-service",
  "job-queue",
  "search-service",
  "search-index",
] as const;

export const CAUSE_CATEGORY_MEANING = "The kind of fault in that component. Name the fault itself, not its symptom.";

export const CAUSE_CATEGORIES = {
  wrong_configuration: "A setting has a harmful value, even if the symptom is a shortage or a failed connection.",
  resource_exhaustion: "Real demand used up memory, disk space or connections, although the limits were set sensibly.",
  expired_certificate: "A certificate that the component presents is past its end date.",
  slow_dependency: "The component answers correctly but far too slowly, without being short of capacity.",
  incompatible_change: "A release of the component changed the form of data that others rely on, against what was agreed.",
  network_failure: "Settings are right and both sides run, but the connection between them fails.",
  code_defect: "The component's own logic is wrong, although its settings and the data it receives are right.",
} as const;

export type CauseCategory = keyof typeof CAUSE_CATEGORIES;
export type Component = (typeof COMPONENTS)[number];
