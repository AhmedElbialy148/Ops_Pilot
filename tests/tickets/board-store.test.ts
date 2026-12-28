import { expect, it, vi } from "vitest";
import { createBoardStore, type Place } from "@/components/tickets/board-store";
import type { Answer, Change } from "@/components/tickets/send";
import type { TicketBoard } from "@/server/tickets/list";
import type { Ticket } from "@/server/tickets/ticket";
import { excerpt, TICKET_STATUSES, type TicketStatus } from "@/server/tickets/vocabulary";

type Order = Partial<Record<TicketStatus, string>>;

/** A board from letters: `{ open: "ab" }`. `versions` are 1 unless given. */
const boardOf = (order: Order, versions: Record<string, number> = {}): TicketBoard => ({
  columns: TICKET_STATUSES.map((status) => ({
    status, total: (order[status] ?? "").length, nextId: null,
    items: [...(order[status] ?? "")].map((id, index) => ({
      id, number: id.charCodeAt(0) - 96, title: id, excerpt: "", status, position: index + 1, version: versions[id] ?? 1, createdAt: "",
      incident: { id: "i", number: 1, title: "x" },
    })),
  })),
});
const stored = (id: string, status: TicketStatus, beforeId: string | null, version: number): Ticket =>
  ({ id, number: 1, title: id, body: "x", status, position: 1, version, incidentId: "i", updatedAt: "", beforeId });

/** A board whose requests wait until the test answers them, in any order. */
function setUp(order: Order) {
  const requests: { id: string; change: Change; answer: (answer: Answer) => Promise<void> }[] = [];
  const refresh = vi.fn();
  const store = createBoardStore(boardOf(order), (id, change) => new Promise((resolve) => {
    requests.push({ id, change, answer: async (answer) => {
      resolve(answer);
      await new Promise((done) => setTimeout(done));
    } });
  }), refresh);
  const shown = () => Object.fromEntries(store.state().columns.filter(({ items }) => items.length).map(({ status, items }) => [status, items.map(({ id }) => id).join("")]));
  const end = (status: TicketStatus): Place => ({ status, followers: [] });
  /** Answers a request the way the server does when it is saved. */
  const save = (index: number) => {
    const { id, change, answer } = requests[index]!;
    return answer({ kind: "saved", ticket: stored(id, change.status!, change.beforeId!, change.version + 1) });
  };
  return { store, requests, refresh, shown, end, save, problem: (id: string) => store.state().problems.get(id) };
}

it("shows a move at once, saves it with its neighbour, and then loads the page again once", async () => {
  const { store, requests, refresh, shown, save } = setUp({ open: "abc", done: "xy" });
  store.move("a", { status: "done", followers: ["y"] });
  expect(shown()).toEqual({ open: "bc", done: "xay" });
  expect([...store.state().saving]).toEqual(["a"]);
  expect(requests.map(({ id, change }) => [id, change])).toEqual([["a", { version: 1, status: "done", beforeId: "y" }]]);
  await save(0);
  expect(shown()).toEqual({ open: "bc", done: "xay" });
  expect(store.state()).toMatchObject({ saving: new Set(), news: "Ticket #1 is now in Done, place 2 of 3." });
  expect(refresh).toHaveBeenCalledTimes(1);
});

it("puts back only the card whose move failed, in its old place, and can try again", async () => {
  const { store, requests, refresh, shown, end, save, problem } = setUp({ open: "abcd" });
  store.move("b", end("done"));
  store.move("c", end("in_progress"));
  expect(shown()).toEqual({ open: "ad", in_progress: "c", done: "b" });
  await requests[0]!.answer({ kind: "lost" });
  expect(shown()).toEqual({ open: "abd", in_progress: "c" });
  expect(problem("b")?.text).toContain("OpsPilot did not answer");
  await save(1);
  expect(shown()).toEqual({ open: "abd", in_progress: "c" });
  expect(problem("c")).toBeUndefined();
  store.retry("b");
  expect(shown()).toEqual({ open: "ad", in_progress: "c", done: "b" });
  expect(problem("b")).toBeUndefined();
  await save(2);
  expect(shown()).toEqual({ open: "ad", in_progress: "c", done: "b" });
  expect(refresh).toHaveBeenCalled();
});

it("does not load the page again while the server is silent", async () => {
  const { store, requests, refresh, end } = setUp({ open: "ab" });
  store.move("a", end("done"));
  await requests[0]!.answer({ kind: "lost" });
  expect(refresh).not.toHaveBeenCalled();
});

it("ends in the last place that was chosen for a card, also when an earlier move of it fails", async () => {
  for (const first of ["saved", "lost"] as const) {
    const { store, requests, shown, end, save, problem } = setUp({ open: "ab" });
    store.move("a", end("in_progress"));
    store.move("a", { status: "open", followers: [] });
    store.move("a", end("done"));
    expect(shown()).toEqual({ open: "b", done: "a" });
    // One request at a time for a card, and the place in between is never sent.
    expect(requests).toHaveLength(1);
    if (first === "saved") await save(0);
    else await requests[0]!.answer({ kind: "lost" });
    expect(shown()).toEqual({ open: "b", done: "a" });
    expect(requests).toHaveLength(2);
    expect(requests[1]!.change).toEqual({ version: first === "saved" ? 2 : 1, status: "done", beforeId: null });
    await save(1);
    expect(shown()).toEqual({ open: "b", done: "a" });
    expect(problem("a")).toBeUndefined();
  }
});

it("goes back to where a card was without asking the server when it was not sent yet", async () => {
  const { store, requests, shown, end, save } = setUp({ open: "abc" });
  store.move("a", end("done"));
  store.move("b", end("done"));
  store.move("b", { status: "open", followers: ["c"] });
  expect(shown()).toEqual({ open: "bc", done: "a" });
  await save(0);
  expect(requests).toHaveLength(1);
  expect(shown()).toEqual({ open: "bc", done: "a" });
});

it("saves moves into one column one after another, and others side by side", async () => {
  const { store, requests, shown, end, save } = setUp({ open: "abc" });
  store.move("a", end("done"));
  store.move("b", { status: "done", followers: ["a"] });
  store.move("c", end("in_progress"));
  expect(requests.map(({ id }) => id)).toEqual(["a", "c"]);
  expect(store.state().unsent).toBe(true);
  // The replies come in the other order.
  await save(1);
  await save(0);
  expect(requests[2]!.change).toEqual({ version: 1, status: "done", beforeId: "a" });
  await save(2);
  expect(shown()).toEqual({ in_progress: "c", done: "ba" });
});

it("does not count on a neighbour that is leaving, or whose own move failed", async () => {
  const leaving = setUp({ open: "a", in_progress: "x", done: "yz" });
  leaving.store.move("x", { status: "done", followers: ["y", "z"] });
  leaving.store.move("a", { status: "done", followers: ["x", "y", "z"] });
  await leaving.requests[0]!.answer({ kind: "lost" });
  expect(leaving.shown()).toEqual({ in_progress: "x", done: "ayz" });
  expect(leaving.requests[1]!.change.beforeId).toBe("y");

  // `a` is sent before `y`, so `y` has to stay until that is saved.
  const counted = setUp({ open: "a", done: "yz" });
  counted.store.move("a", { status: "done", followers: ["y", "z"] });
  counted.store.move("y", counted.end("open"));
  expect(counted.requests).toHaveLength(1);
  await counted.save(0);
  expect(counted.requests).toHaveLength(2);
  expect(counted.shown()).toEqual({ open: "y", done: "az" });
});

it("shows the stored place of a card that was changed elsewhere, and drops what was still planned for it", async () => {
  const { store, requests, refresh, shown, end, problem } = setUp({ open: "abc", in_progress: "x" });
  store.move("a", end("done"));
  store.move("a", { status: "open", followers: [] });
  store.move("b", end("in_progress"));
  await requests[0]!.answer({ kind: "conflict", ticket: { ...stored("a", "in_progress", "x", 4), title: "New" } });
  expect(shown()).toEqual({ open: "c", in_progress: "axb" });
  expect(problem("a")).toEqual({ text: "It was changed elsewhere, so it was not moved. This is its latest place: In progress, place 1 of 3.", retry: undefined });
  expect(store.state().columns[1]!.items[0]!.title).toBe("New");
  expect(requests.map(({ id }) => id)).toEqual(["a", "b"]);
  expect(refresh).not.toHaveBeenCalled();
});

it("says nothing when a lost move turns out to be saved", async () => {
  const { store, requests, shown, end, problem } = setUp({ open: "ab" });
  store.move("a", end("done"));
  await requests[0]!.answer({ kind: "lost" });
  store.retry("a");
  await requests[1]!.answer({ kind: "conflict", ticket: stored("a", "done", null, 2) });
  expect(shown()).toEqual({ open: "b", done: "a" });
  expect(problem("a")).toBeUndefined();
});

it("ignores a page that was read before a move was saved, and takes a newer one", async () => {
  const { store, shown, end, save } = setUp({ open: "ab" });
  store.move("a", end("done"));
  await save(0);
  store.accept(boardOf({ open: "ab" }));
  expect(shown()).toEqual({ open: "b", done: "a" });
  store.accept(boardOf({ open: "cb", in_progress: "a" }, { a: 3 }));
  expect(shown()).toEqual({ open: "cb", in_progress: "a" });
  // An open move stays on top.
  store.move("b", end("done"));
  store.accept(boardOf({ open: "bc", in_progress: "a" }, { a: 3 }));
  expect(shown()).toEqual({ open: "c", in_progress: "a", done: "b" });
});

it("ignores a late reply when a newer copy is known", async () => {
  const { store, shown, end, save } = setUp({ open: "ab" });
  store.move("a", end("done"));
  // Saved, and then moved on by someone else, before the reply arrives.
  store.accept(boardOf({ open: "b", in_progress: "a" }, { a: 5 }));
  await save(0);
  expect(shown()).toEqual({ open: "b", in_progress: "a" });
});

it("removes a card that is gone, and stops when the demo has ended", async () => {
  const { store, requests, shown, end } = setUp({ open: "abc" });
  store.move("a", end("done"));
  await requests[0]!.answer({ kind: "gone" });
  expect(shown()).toEqual({ open: "bc" });
  expect(store.state().notice).toBe("Ticket #1 does not exist any more.");
  store.move("b", end("done"));
  await requests[1]!.answer({ kind: "ended", detail: "This demo has ended." });
  store.move("c", end("done"));
  expect(shown()).toEqual({ open: "bc" });
  expect(store.state()).toMatchObject({ ended: "This demo has ended.", saving: new Set() });
  expect(requests).toHaveLength(2);
});

it("tells when everything is saved, and whether it went well", async () => {
  const { store, requests, end, save } = setUp({ open: "ab" });
  expect(await store.settled()).toBe(true);
  store.move("a", end("done"));
  const well = store.settled();
  await save(0);
  expect(await well).toBe(true);
  store.move("b", end("done"));
  const failed = store.settled();
  await requests[1]!.answer({ kind: "lost" });
  expect(await failed).toBe(false);
  // The message was there to read, so it is in nobody's way any more.
  expect(await store.settled()).toBe(true);
});

it("puts a card before the tickets that are not shown when a column is cut", async () => {
  const board = boardOf({ open: "a", done: "x" });
  Object.assign(board.columns[2]!, { total: 5, nextId: "hidden" });
  const sent: Change[] = [];
  const store = createBoardStore(board, async (id, change) => {
    sent.push(change);
    return { kind: "saved", ticket: stored(id, "done", "hidden", 2) };
  }, () => {});
  store.move("a", { status: "done", followers: [] });
  await store.settled();
  expect(sent).toEqual([{ version: 1, status: "done", beforeId: "hidden" }]);
  expect(store.state().columns[2]).toMatchObject({ total: 6, items: [{ id: "x" }, { id: "a" }] });
});

it("shortens a text to one line", () => {
  expect(excerpt("One.\n\n  Two\tthree. ")).toBe("One. Two three.");
  expect(excerpt("😀".repeat(500))).toBe(`${"😀".repeat(160)}…`);
});
