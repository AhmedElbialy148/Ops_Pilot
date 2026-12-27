import { after } from "next/server";
import { requireSession } from "@/server/auth/session";
import { route } from "@/server/http/problem";
import { runEvents } from "@/server/runs/events";
import { advanceRun } from "@/server/runs/execute";

export const maxDuration = 300;

export const GET = route(async (request: Request, { params }: { params: Promise<{ id: string }> }) => {
  const session = await requireSession();
  const runId = (await params).id;
  let current: Promise<void> | null = null;
  const reply = await runEvents(session, runId, request.headers.get("last-event-id"), {
    signal: request.signal,
    advance: (segmentMs) => {
      current ??= advanceRun({ workspaceId: session.workspaceId, runId }, { segmentMs }).finally(() => (current = null));
    },
  });
  // Keeps the server going when the browser leaves in the middle of a part.
  after(async () => current);
  return reply;
});
