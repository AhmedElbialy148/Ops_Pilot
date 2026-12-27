import type { Tone } from "@/components/ui/badge";
import type { IncidentEvent } from "@/server/incidents/incident";
import type { Severity, Status } from "@/server/incidents/vocabulary";

export const SEVERITY: Record<Severity, { label: string; tone: Tone }> = {
  critical: { label: "Critical", tone: "danger" },
  high: { label: "High", tone: "warning" },
};

export const STATUS: Record<Status, { label: string; tone: Tone; action: string }> = {
  open: { label: "Open", tone: "neutral", action: "Reopen" },
  investigating: { label: "Investigating", tone: "warning", action: "Mark as investigating" },
  resolved: { label: "Resolved", tone: "success", action: "Mark as resolved" },
  closed: { label: "Closed", tone: "neutral", action: "Close incident" },
};

const errors = (count: number, more = "") => `${count} ${more}${count === 1 ? "error" : "errors"}`;

/** One timeline entry as a sentence. */
export function describeEvent(event: IncidentEvent): string {
  if (event.kind === "status_changed") {
    const { from, to } = event.details;
    return `${event.by} changed the status from ${STATUS[from].label} to ${STATUS[to].label}`;
  }
  const { errors: count, fatal } = event.details;
  const deadly = fatal > 0 ? `, ${fatal} of them fatal` : "";
  return event.kind === "opened"
    ? `OpsPilot opened the incident after ${errors(count)}${deadly}`
    : `${errors(count, "more ")} arrived${deadly}`;
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** Written out by hand, so that the server and every browser produce the same text. */
export function formatTime(iso: string, seconds = false): string {
  const day = `${Number(iso.slice(8, 10))} ${MONTHS[Number(iso.slice(5, 7)) - 1]}`;
  return seconds ? `${day} ${iso.slice(11, 19)}` : `${day} ${iso.slice(0, 4)}, ${iso.slice(11, 16)} UTC`;
}
