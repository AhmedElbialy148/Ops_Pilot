"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent, type PointerEvent } from "react";
import shared from "@/components/incidents/incidents.module.css";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import type { TicketBoard, TicketItem } from "@/server/tickets/list";
import { TICKET_STATUSES, type TicketStatus } from "@/server/tickets/vocabulary";
import { createBoardStore, placeOf, type Problem } from "./board-store";
import { sendChange } from "./send";
import styles from "./tickets.module.css";
import { useDrag, type Target } from "./use-drag";
import { openBoard } from "./view-switch";
import { TICKET_STATUS } from "./words";

const label = (status: TicketStatus) => TICKET_STATUS[status].label;

/**
 * The tickets as cards in three columns. A card moves by dragging it, with the arrow keys on its handle, or with its Move
 * menu. All three end in the same `moveTo`.
 */
export function Board({ initial }: { initial: TicketBoard }) {
  const router = useRouter();
  const [store] = useState(() => createBoardStore(initial, sendChange, () => router.refresh()));
  const { columns, saving, problems, unsent, news, notice, ended } = useSyncExternalStore(store.subscribe, store.state, store.state);
  useEffect(() => store.accept(initial), [initial, store]);
  useEffect(() => {
    openBoard.settled = store.settled;
    return () => void (openBoard.settled = null);
  }, [store]);
  useEffect(() => {
    if (!unsent) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [unsent]);

  /** The card whose Move menu is open. */
  const [menu, setMenu] = useState<string | null>(null);
  /** The card that the arrow keys move, and where it would go. */
  const [lifted, setLifted] = useState<{ id: string; target: Target } | null>(null);

  const itemsOf = (status: TicketStatus) => columns.find((column) => column.status === status)!.items;
  /** The cards that this one can be placed between. */
  const others = (status: TicketStatus, id: string) => itemsOf(status).filter((item) => item.id !== id);

  function moveTo(id: string, { status, beforeId }: Target) {
    const ids = others(status, id).map((item) => item.id);
    store.move(id, { status, followers: beforeId && ids.includes(beforeId) ? ids.slice(ids.indexOf(beforeId)) : [] });
  }

  // A card that changes its column is drawn anew, which loses the focus. It goes back to the same control of the card.
  const focused = useRef<{ id: string; control: string } | null>(null);
  const { board, drag, start } = useDrag((id, target) => {
    focused.current = { id, control: "handle" };
    moveTo(id, target);
  });
  useLayoutEffect(() => {
    const { id, control } = focused.current ?? {};
    if (!id || document.activeElement !== document.body) return;
    const card = board.current?.querySelector(`[data-card="${id}"]`);
    card?.querySelector<HTMLElement>(`[data-control="${control}"]`)?.focus();
  }, [board, columns]);

  function pick(item: TicketItem) {
    const { id, number } = item;
    if (lifted?.id === id) {
      setLifted(null);
      const at = placeOf(columns, id)!;
      const target = lifted.target;
      if (at.status === target.status && (itemsOf(at.status)[at.index + 1]?.id ?? null) === target.beforeId) store.say(`Ticket #${number} stays where it was.`);
      else moveTo(id, target);
      return;
    }
    const at = placeOf(columns, id)!;
    const target = { status: at.status, beforeId: itemsOf(at.status)[at.index + 1]?.id ?? null };
    setMenu(null);
    setLifted({ id, target });
    store.say(`Picked up ticket #${number}. ${describe(id, target)} Arrow keys choose a place, Space drops it, Escape cancels.`);
  }

  function describe(id: string, { status, beforeId }: Target) {
    const all = others(status, id);
    const index = beforeId ? all.findIndex((item) => item.id === beforeId) : all.length;
    return `${label(status)}, place ${index + 1} of ${all.length + 1}.`;
  }

  function steer(event: KeyboardEvent, id: string) {
    if (lifted?.id !== id) return;
    if (event.key === "Escape") return cancel();
    const step = { ArrowUp: [0, -1], ArrowDown: [0, 1], ArrowLeft: [-1, 0], ArrowRight: [1, 0] }[event.key];
    if (!step) return;
    event.preventDefault();
    const { status, beforeId } = lifted.target;
    const now = others(status, id);
    const place = now.findIndex((item) => item.id === beforeId);
    const index = (place < 0 ? now.length : place) + step[1]!;
    const next = TICKET_STATUSES[TICKET_STATUSES.indexOf(status) + step[0]!];
    if (!next || index < 0 || index > (step[0] ? Infinity : now.length)) return;
    const target = { status: next, beforeId: others(next, id)[index]?.id ?? null };
    setLifted({ id, target });
    store.say(describe(id, target));
  }

  function cancel() {
    setLifted(null);
    store.say("Cancelled. The ticket stays where it was.");
  }

  const held = drag ?? lifted;
  return (
    <>
      <p role="status" className={styles.hidden}>{news}</p>
      <p id="how-to-move" className={styles.hidden}>Press Space or Enter to pick the ticket up, then use the arrow keys.</p>
      {notice && <p className={shared.error}>{notice}</p>}
      {ended && <p className={shared.error}>{ended} <Link href="/">Go to the start page</Link></p>}
      <div
        ref={board} className={styles.board}
        onFocus={({ target }) => {
          const id = target.closest<HTMLElement>("[data-card]")?.dataset.card;
          focused.current = id ? { id, control: target.dataset.control ?? "title" } : null;
        }}
        onBlur={() => (focused.current = null)}
      >
        {columns.map(({ status, total, items }) => (
          <section
            key={status} className={styles.column} aria-labelledby={`column-${status}`} data-column={status}
            data-target={held?.target?.status === status || undefined}
          >
            <h3 id={`column-${status}`} className={shared.heading}>
              <Badge tone={TICKET_STATUS[status].tone}>{label(status)}</Badge> <span className={shared.muted}>{total}</span>
            </h3>
            {items.length === 0 && <p className={shared.muted}>No tickets</p>}
            <ol className={styles.cards} aria-label={label(status)} data-drop={held?.target?.status === status && !held.target.beforeId ? "end" : undefined}>
              {items.map((item, index) => (
                <Card
                  key={item.id} item={item} index={index} last={index === items.length - 1}
                  held={held?.id === item.id} lifted={lifted?.id === item.id} drop={held?.target?.beforeId === item.id}
                  saving={saving.has(item.id)} problem={problems.get(item.id)} open={menu === item.id} ended={ended !== null}
                  onPress={(event) => start(event, item.id)}
                  onPick={() => pick(item)}
                  onKey={(event) => steer(event, item.id)}
                  onLeave={() => lifted?.id === item.id && cancel()}
                  onMenu={(open) => setMenu(open ? item.id : null)}
                  onRetry={() => {
                    focused.current = { id: item.id, control: "move" };
                    store.retry(item.id);
                  }}
                  onStatus={(to) => {
                    focused.current = { id: item.id, control: "move" };
                    setMenu(null);
                    moveTo(item.id, { status: to, beforeId: null });
                  }}
                  onStep={(step) => moveTo(item.id, { status, beforeId: others(status, item.id)[index + step]?.id ?? null })}
                />
              ))}
            </ol>
            {total > items.length && (
              <p className={shared.muted}>The first {items.length} of {total} are shown. The table has all of them.</p>
            )}
          </section>
        ))}
      </div>
    </>
  );
}

type CardProps = {
  item: TicketItem;
  index: number;
  last: boolean;
  /** It is being moved, and `lifted` when that is done with the keys. */
  held: boolean;
  lifted: boolean;
  /** The card that is being moved would go before this one. */
  drop: boolean;
  saving: boolean;
  problem?: Problem;
  open: boolean;
  ended: boolean;
  onPress: (event: PointerEvent<HTMLElement>) => void;
  onPick: () => void;
  onKey: (event: KeyboardEvent) => void;
  onLeave: () => void;
  onMenu: (open: boolean) => void;
  onRetry: () => void;
  onStatus: (status: TicketStatus) => void;
  onStep: (step: -1 | 1) => void;
};

function Card({ item, index, last, held, lifted, drop, saving, problem, open, ended, onPress, onPick, onKey, onLeave, onMenu, onRetry, onStatus, onStep }: CardProps) {
  const { id, number, title, excerpt, status, incident } = item;
  const menu = useRef<HTMLButtonElement>(null);
  /** Not `disabled`, which would take the focus away from someone using the keyboard. */
  const option = (text: string, possible: boolean, choose: () => void, control: string) => (
    <Button variant="secondary" data-control={control} aria-disabled={!possible} className={possible ? "" : styles.off} onClick={() => possible && choose()}>
      {text}
    </Button>
  );
  return (
    <li
      className={styles.card} data-card={id} data-held={held || undefined} data-drop={drop ? "before" : undefined} aria-busy={saving}
      onPointerDown={ended ? undefined : onPress} onDragStart={(event) => event.preventDefault()}
      onKeyDown={(event) => {
        if (!open || event.key !== "Escape") return;
        menu.current?.focus();
        onMenu(false);
      }}
    >
      <p className={styles.name}>
        <span className={shared.muted}>#{number}</span>{" "}
        <Link href={`/tickets/${id}`} prefetch={false} data-control="title" className={shared.outside}>{title}</Link>
      </p>
      <p className={`${styles.excerpt} ${shared.outside}`}>{excerpt}</p>
      <p className={shared.muted}>
        <Link href={`/incidents/${incident.id}`} prefetch={false} data-control="incident">Incident #{incident.number}</Link>
        {saving && " · Saving…"}
      </p>
      {problem && (
        <div className={styles.problem}>
          <p>{problem.text}</p>
          {problem.retry && !ended && <Button variant="secondary" data-control="retry" onClick={onRetry}>Try again</Button>}
        </div>
      )}
      {!ended && (
        <div className={styles.controls}>
          <Button
            variant="secondary" className={styles.handle} data-control="handle" aria-label={`Drag ticket #${number}`} aria-pressed={lifted}
            aria-describedby="how-to-move" onKeyDown={onKey} onBlur={onLeave}
            // With the mouse it is dragged. Only keys and screen readers click without a count.
            onClick={(event) => event.detail === 0 && onPick()}
          >
            <span aria-hidden="true">⠿</span>
          </Button>
          <Button
            ref={menu} variant="secondary" data-control="move" aria-expanded={open} aria-controls={open ? `move-${id}` : undefined}
            onClick={() => onMenu(!open)}
          >
            Move <span className={styles.hidden}>ticket #{number}</span>
          </Button>
        </div>
      )}
      {open && !ended && (
        <div id={`move-${id}`} role="group" aria-label={`Move ticket #${number} to`} className={styles.menu}>
          {TICKET_STATUSES.map((to) => (
            <span key={to}>{option(label(to), to !== status, () => onStatus(to), `to-${to}`)}</span>
          ))}
          {option("Up", index > 0, () => onStep(-1), "up")}
          {option("Down", !last, () => onStep(1), "down")}
        </div>
      )}
    </li>
  );
}
