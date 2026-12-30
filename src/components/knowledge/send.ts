import type { Refusal } from "@/components/integrations/send";

/** One request about documents. `body` is null when OpsPilot had nothing to say. */
export async function send<Reply>(method: "GET" | "POST" | "DELETE", path = "", file?: File): Promise<{ body: Reply } | Refusal> {
  try {
    const reply = await fetch(`/api/documents${path}`, { method, body: file, signal: AbortSignal.timeout(file ? 120_000 : 30_000) });
    if (reply.status === 204) return { body: null as Reply };
    const body = await reply.json();
    return reply.ok ? { body } : { error: body.detail, ended: reply.status === 401 };
  } catch {
    return { error: "OpsPilot did not answer. Check your connection, reload the page and look whether it worked." };
  }
}
