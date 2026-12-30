import type { Tone } from "@/components/ui/badge";
import type { EvidenceItem, Finding, RunStatus } from "@/server/runs/run";

export const RUN_STATUS: Record<RunStatus, { label: string; tone: Tone }> = {
  queued: { label: "Waiting to start", tone: "neutral" },
  running: { label: "Running", tone: "warning" },
  waiting_approval: { label: "Waiting for approval", tone: "warning" },
  completed: { label: "Finished", tone: "success" },
  failed: { label: "Failed", tone: "danger" },
  cancelled: { label: "Cancelled", tone: "neutral" },
};

export const QUALIFIER: Record<Finding["qualifier"], { label: string; tone: Tone }> = {
  well_supported: { label: "Well supported", tone: "success" },
  plausible: { label: "Plausible", tone: "warning" },
  weak: { label: "Weak", tone: "neutral" },
};

/** Without this, the findings are only places to look. */
export const isCauseKnown = (findings: Pick<Finding, "qualifier">[]) => findings.some(({ qualifier }) => qualifier !== "weak");
export const NOT_KNOWN = "The cause is not known. The evidence does not show it clearly enough.";

const CAUSE: Record<string, string> = {
  wrong_configuration: "Wrong setting",
  resource_exhaustion: "Out of memory, space or connections",
  expired_certificate: "Expired certificate",
  slow_dependency: "Slow dependency",
  incompatible_change: "Incompatible change",
  network_failure: "Network failure",
  code_defect: "Fault in the code",
};
export const describeCause = (category: string) => CAUSE[category] ?? category.replaceAll("_", " ");

export const EVIDENCE_KIND: Record<EvidenceItem["kind"], string> = {
  log: "Log", change: "Change", passage: "Document", incident: "Earlier incident",
};

const TOOL: Record<string, { doing: string; done: string; noun: string }> = {
  search_logs: { doing: "Searching the logs", done: "Searched the logs", noun: "log search" },
  list_changes: { doing: "Checking recent changes", done: "Checked recent changes", noun: "check of recent changes" },
  search_runbooks: { doing: "Reading the runbooks", done: "Read the runbooks", noun: "runbook search" },
  find_earlier_incidents: { doing: "Looking for earlier incidents", done: "Looked for earlier incidents", noun: "search for earlier incidents" },
};
export const describeTool = (name: string) =>
  TOOL[name] ?? { doing: `Using ${name}`, done: `Used ${name}`, noun: name };

/** Notices name the agent's tools. People know them by what they do. */
export const describeNotice = (message: string) =>
  Object.keys(TOOL).reduce((text, name) => text.replaceAll(name, `the ${TOOL[name]!.noun}`), message);

export const formatDuration = (ms: number) => (ms < 1_000 ? `${ms} ms` : `${(ms / 1_000).toFixed(1)} s`);
