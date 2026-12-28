import type { TicketBoard, TicketItem } from "@/server/tickets/list";
import { excerpt, TICKET_STATUSES, type TicketStatus } from "@/server/tickets/vocabulary";
import type { Answer, Change } from "./send";
import { TICKET_STATUS } from "./words";

/** Where a card goes: before the first of `followers` that is still in the column, otherwise to its end. */
export type Place = { status: TicketStatus; followers: string[] };

type Move = {
  id: string;
  place: Place;
  /** The copy that the person saw. */
  version: number;
  /** Set once it was sent. */
  sent?: { beforeId: string | null };
};

type Column = {
  ids: string[];
  /** Stored tickets of the column that are not shown, and the first of them. */
  hidden: number;
  nextId: string | null;
};
type Columns = Record<TicketStatus, Column>;

export type Problem = { text: string; retry?: Place };

export type BoardState = {
  columns: { status: TicketStatus; total: number; items: TicketItem[] }[];
  /** Cards whose move is not saved yet. */
  saving: ReadonlySet<string>;
  problems: ReadonlyMap<string, Problem>;
  /** A move still waits for an earlier one, so leaving now would lose it. */
  unsent: boolean;
  /** Said to screen readers. */
  news: string;
  /** About a card that is gone. */
  notice: string;
  /** Why nothing can be saved any more. */
  ended: string | null;
};

const without = (columns: Columns, id: string): Columns =>
  Object.fromEntries(TICKET_STATUSES.map((status) => [status, { ...columns[status], ids: columns[status].ids.filter((one) => one !== id) }])) as Columns;

function put(columns: Columns, id: string, { status, followers }: Place): Columns {
  const next = without(columns, id);
  const { ids } = next[status];
  const before = followers.find((one) => ids.includes(one));
  ids.splice(before === undefined ? ids.length : ids.indexOf(before), 0, id);
  return next;
}

/** Where the card is now. */
export function placeOf(columns: readonly { status: TicketStatus; items: readonly { id: string }[] }[], id: string): { status: TicketStatus; index: number } | null {
  for (const { status, items } of columns) {
    const index = items.findIndex((item) => item.id === id);
    if (index >= 0) return { status, index };
  }
  return null;
}

/**
 * The board's tickets, and the moves that are not saved yet.
 *
 * What the server confirmed and what the person did are kept apart. The board shows the confirmed tickets with the open
 * moves on top, so taking back one move cannot touch another card. A confirmed copy only gives way to a newer version, in
 * whatever order replies and refreshed pages arrive.
 *
 * Moves of different cards are sent side by side, except into the same column: there the order in which they are saved
 * decides the order of the cards.
 */
export function createBoardStore(initial: TicketBoard, send: (id: string, change: Change) => Promise<Answer>, refresh: () => void) {
  let tickets = new Map<string, TicketItem>();
  let confirmed = {} as Columns;
  let moves: Move[] = [];
  const problems = new Map<string, Problem>();
  let news = "", notice = "", ended: string | null = null;
  /** The server has something newer than this page. */
  let outdated = false;
  let waiting: (() => void)[] = [];
  const listeners = new Set<() => void>();

  function load(board: TicketBoard) {
    tickets = new Map(board.columns.flatMap(({ items }) => items.map((item) => [item.id, item])));
    confirmed = Object.fromEntries(board.columns.map(({ status, total, items, nextId }) =>
      [status, { ids: items.map(({ id }) => id), hidden: total - items.length, nextId }])) as Columns;
  }

  const shown = (open = moves) => open.reduce((columns, { id, place }) => (tickets.has(id) ? put(columns, id, place) : columns), confirmed);
  const same = (a: Columns, b: Columns) => TICKET_STATUSES.every((status) => a[status].ids.join() === b[status].ids.join());

  function describe(): BoardState {
    const columns = shown();
    return {
      columns: TICKET_STATUSES.map((status) => ({
        status, total: columns[status].ids.length + columns[status].hidden,
        items: columns[status].ids.map((id) => ({ ...tickets.get(id)!, status })),
      })),
      saving: new Set(moves.map(({ id }) => id)), problems: new Map(problems), unsent: moves.some(({ sent }) => !sent), news, notice, ended,
    };
  }
  load(initial);
  let state = describe();

  function changed() {
    state = describe();
    listeners.forEach((listener) => listener());
    if (moves.length > 0) return;
    waiting.forEach((done) => done());
    waiting = [];
  }

  const name = (id: string) => `#${tickets.get(id)?.number}`;
  function whereIs(id: string): string {
    const at = placeOf(state.columns, id);
    if (!at) return "";
    return `${TICKET_STATUS[at.status].label}, place ${at.index + 1} of ${state.columns.find(({ status }) => status === at.status)!.items.length}`;
  }

  function sendNext() {
    for (const [index, move] of moves.entries()) {
      if (move.sent) continue;
      const { id, place } = move;
      const blocked = moves.slice(0, index).some((one) => one.id === id || one.place.status === place.status)
        // Sent already, and it counts on this card to stay where it is.
        || moves.some((one) => one.sent?.beforeId === id);
      if (blocked) continue;
      const column = confirmed[place.status];
      const leaving = (one: string) => moves.some((other) => other.id === one && other.place.status !== place.status);
      const beforeId = place.followers.find((one) => one !== id && column.ids.includes(one) && !leaving(one)) ?? column.nextId;
      move.sent = { beforeId };
      void send(id, { version: move.version, status: place.status, beforeId }).then((answer) => settle(move, answer));
    }
  }

  /** Takes over a copy from the server, unless a newer one is known. */
  function confirm(ticket: Extract<Answer, { kind: "saved" }>["ticket"]) {
    const known = tickets.get(ticket.id);
    if (!known || known.version > ticket.version) return;
    const { title, body, status, position, version, beforeId } = ticket;
    tickets.set(ticket.id, { ...known, title, excerpt: excerpt(body), status, position, version });
    confirmed = put(confirmed, ticket.id, { status, followers: beforeId ? [beforeId] : [] });
  }

  function settle(move: Move, answer: Answer) {
    const { id, place, version } = move;
    const drop = () => (moves = moves.filter((one) => one.id !== id));
    const fail = (text: string, retry?: Place) => {
      problems.set(id, { text, retry });
      news = `Ticket ${name(id)}: ${text}`;
    };
    moves = moves.filter((one) => one !== move);
    const superseded = moves.some((one) => one.id === id);
    let answered = true;

    if (answer.kind === "saved" || answer.kind === "conflict") {
      const { ticket } = answer;
      // After a lost reply, the ticket can already be where the person wanted it.
      const arrived = answer.kind === "saved" || (ticket.status === place.status && ticket.beforeId === move.sent!.beforeId);
      confirm(ticket);
      outdated = true;
      if (arrived) {
        // The next move of this card was made on top of this one.
        for (const one of moves) if (one.id === id && one.version === version) one.version = ticket.version;
        state = describe();
        if (!superseded) news = `Ticket ${name(id)} is now in ${whereIs(id)}.`;
      } else {
        drop();
        state = describe();
        fail(`It was changed elsewhere, so it was not moved. This is its latest place: ${whereIs(id)}.`);
      }
    } else if (answer.kind === "gone") {
      drop();
      notice = news = `Ticket ${name(id)} does not exist any more.`;
      confirmed = without(confirmed, id);
      problems.delete(id);
      outdated = true;
    } else if (answer.kind === "ended") {
      moves = [];
      ended = news = answer.detail;
    } else if (answer.kind === "refused") {
      outdated = true;
      // Only the neighbour can be wrong: someone else moved it.
      const neighbour = answer.errors.some(({ field }) => field === "beforeId");
      if (!superseded) fail(neighbour ? "The column has changed, so it was not moved." : `It was not moved. ${answer.detail}`, neighbour ? place : undefined);
    } else {
      answered = false;
      if (!superseded) fail("OpsPilot did not answer, so it was put back. Check your connection.", place);
    }

    sendNext();
    changed();
    // Loads this page again, for what other people changed and for screens behind the Back button. Not while the server is
    // silent: the browser would then leave the page.
    if (outdated && answered && !ended && moves.length === 0) {
      outdated = false;
      refresh();
    }
  }

  const store = {
    subscribe: (listener: () => void) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    state: () => state,

    /** Shows the move at once and saves it. The last place that was chosen for a card is the one that counts. */
    move(id: string, place: Place) {
      const ticket = tickets.get(id);
      if (!ticket || ended) return;
      const before = shown();
      moves = moves.filter((one) => one.id !== id || one.sent);
      problems.delete(id);
      notice = "";
      const next = put(before, id, place);
      if (!same(next, shown())) {
        const { status } = place;
        const { ids } = next[status];
        moves.push({ id, place: { status, followers: ids.slice(ids.indexOf(id) + 1) }, version: ticket.version });
        news = `Moving ticket ${name(id)} to ${TICKET_STATUS[status].label}.`;
      }
      sendNext();
      changed();
    },

    retry(id: string) {
      const place = problems.get(id)?.retry;
      if (place) store.move(id, place);
    },

    /** A newer copy of the page's data. One that was read before a move was saved is ignored. */
    accept(board: TicketBoard) {
      if (board.columns.some(({ items }) => items.some(({ id, version }) => version < (tickets.get(id)?.version ?? 0)))) return;
      load(board);
      // What failed without an answer can turn out to be saved.
      for (const [id, { retry }] of problems) if (!tickets.has(id) || (retry && same(put(confirmed, id, retry), confirmed))) problems.delete(id);
      changed();
    },

    say(text: string) {
      news = text;
      changed();
    },

    /** Resolves once nothing is being saved. False when a move failed meanwhile, so that its message can be read first. */
    settled: async () => {
      if (moves.length === 0) return true;
      await new Promise<void>((done) => waiting.push(done));
      return problems.size === 0 && !ended && !notice;
    },
  };
  return store;
}

export type BoardStore = ReturnType<typeof createBoardStore>;
