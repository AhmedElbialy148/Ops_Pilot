import { Badge } from "@/components/ui/badge";
import type { Severity, Status } from "@/server/incidents/vocabulary";
import { formatTime, SEVERITY, STATUS } from "./words";

export const SeverityBadge = ({ severity }: { severity: Severity }) => (
  <Badge tone={SEVERITY[severity].tone}>{SEVERITY[severity].label}</Badge>
);

export const StatusBadge = ({ status }: { status: Status }) => (
  <Badge tone={STATUS[status].tone}>{STATUS[status].label}</Badge>
);

/** With `seconds`, a short form for lists of logs; say there that times are in UTC. */
export const Time = ({ at, seconds }: { at: string; seconds?: boolean }) => (
  <time dateTime={at}>{formatTime(at, seconds)}</time>
);
