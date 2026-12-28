export type Refusal = {
  error: string;
  /** The sign-in has ended, so nothing more can be done here. */
  ended?: boolean;
};

/** Sends one change of a project. `body` is what OpsPilot replied, or null when it had nothing to say. */
export async function send<Reply>(method: "POST" | "PATCH" | "DELETE", path: string, data?: object): Promise<{ body: Reply } | Refusal> {
  try {
    const reply = await fetch(`/api/projects${path}`, {
      method,
      ...(data && { headers: { "content-type": "application/json" }, body: JSON.stringify(data) }),
      // Deleting a project with many logs takes longest.
      signal: AbortSignal.timeout(method === "DELETE" ? 300_000 : 15_000),
    });
    if (reply.status === 204) return { body: null as Reply };
    const body = await reply.json();
    if (reply.ok) return { body };
    const messages: string[] = body.errors?.map(({ message }: { message: string }) => message) ?? [];
    return { error: messages.length > 0 ? messages.join(" ") : body.detail, ended: reply.status === 401 };
  } catch {
    return { error: "OpsPilot did not answer, so this may not be saved. Check your connection, reload the page and look." };
  }
}
