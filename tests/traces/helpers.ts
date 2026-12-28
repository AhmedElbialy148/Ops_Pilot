import { renderToStaticMarkup } from "react-dom/server";
import type { Trace } from "@/server/traces/trace";
import type { RunList } from "@/server/traces/list";
import { HOST, type Guest } from "../access/helpers";
import { visitorOf } from "../runs/helpers";

/** What the browser of `member` gets. Needs headersMock() from ../runs/helpers. */
export async function getRuns(member: Pick<Guest, "browser">, query = ""): Promise<Response> {
  return visitorOf(member, async () =>
    (await import("@/app/api/runs/route")).GET(new Request(`https://${HOST}/api/runs${query}`)));
}

export const listed = async (member: Guest, query = ""): Promise<RunList> => (await getRuns(member, query)).json();

/** The HTML of a run's page. Fails the way Next.js expects when the page is not found. */
export async function tracePage(member: Pick<Guest, "browser">, id: string): Promise<string> {
  return visitorOf(member, async () => {
    const { default: Page } = await import("@/app/(console)/investigations/[id]/page");
    return renderToStaticMarkup(await Page({ params: Promise.resolve({ id }) }));
  });
}

export type ToolEntry = Extract<Trace["entries"][number], { kind: "tool" }>;
export const toolsIn = (trace: Trace) => trace.entries.filter((entry): entry is ToolEntry & { at: string } => entry.kind === "tool");
