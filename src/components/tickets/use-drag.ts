import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import type { TicketStatus } from "@/server/tickets/vocabulary";

/** A place between the cards: before this one, or at the end of the column. */
export type Target = { status: TicketStatus; beforeId: string | null };

/** Pixels before a press becomes a drag, so that a click stays a click. */
const START = 6;
/** Near the top and bottom of the window the page scrolls along, by this many pixels a frame. */
const EDGE = 70;
const SCROLL = 9;
/** Kept free under the board. */
const MARGIN = 20;

/** The place under a point of the window, or null outside the columns. */
function targetAt(board: HTMLElement, id: string, x: number, y: number): Target | null {
  for (const column of board.querySelectorAll<HTMLElement>("[data-column]")) {
    const area = column.getBoundingClientRect();
    if (x < area.left || x > area.right || y < area.top || y > area.bottom) continue;
    const next = [...column.querySelectorAll<HTMLElement>("[data-card]")].find((card) => {
      const { top, height } = card.getBoundingClientRect();
      return card.dataset.card !== id && y < top + height / 2;
    });
    return { status: column.dataset.column as TicketStatus, beforeId: next?.dataset.card ?? null };
  }
  return null;
}

/**
 * Dragging with a mouse, a pen or a finger. A finger only drags by the handle, so that the rest of a card scrolls the page.
 * The card follows the pointer without a render; only a new target causes one.
 */
export function useDrag(onDrop: (id: string, target: Target) => void) {
  const board = useRef<HTMLDivElement>(null);
  const [drag, setDrag] = useState<{ id: string; target: Target | null } | null>(null);
  const stop = useRef<(() => void) | null>(null);
  useEffect(() => () => stop.current?.(), []);

  function start(event: ReactPointerEvent<HTMLElement>, id: string) {
    const pressed = event.target as Element;
    const handle = pressed.closest("[data-control='handle']") !== null;
    if (event.button !== 0 || !event.isPrimary || stop.current) return;
    if (!handle && (event.pointerType === "touch" || pressed.closest("button"))) return;

    const card = event.currentTarget;
    const from = { x: event.clientX, y: event.clientY, scroll: window.scrollY };
    let at = { x: from.x, y: from.y };
    let target: Target | null = null;
    let moving = false;
    let frame = 0;

    function follow() {
      card.style.transform = `translate(${at.x - from.x}px, ${at.y - from.y + window.scrollY - from.scroll}px)`;
      const next = targetAt(board.current!, id, at.x, at.y);
      if (next?.status === target?.status && next?.beforeId === target?.beforeId) return;
      target = next;
      setDrag({ id, target });
    }
    function scroll() {
      // Down only to the end of the board: the card that follows would make the page longer and longer.
      const more = board.current!.getBoundingClientRect().bottom > window.innerHeight - MARGIN;
      const step = at.y < EDGE ? -SCROLL : at.y > window.innerHeight - EDGE && more ? SCROLL : 0;
      if (step !== 0) {
        window.scrollBy({ top: step, behavior: "instant" });
        follow();
      }
      frame = requestAnimationFrame(scroll);
    }
    const listening = new AbortController();
    const { signal } = listening;
    const end = stop.current = () => {
      stop.current = null;
      listening.abort();
      cancelAnimationFrame(frame);
      card.style.transform = "";
      setDrag(null);
    };

    window.addEventListener("pointermove", (move) => {
      if (move.pointerId !== event.pointerId) return;
      at = { x: move.clientX, y: move.clientY };
      if (!moving) {
        if (Math.hypot(at.x - from.x, at.y - from.y) < START) return;
        moving = true;
        setDrag({ id, target });
        frame = requestAnimationFrame(scroll);
      }
      follow();
    }, { signal });
    window.addEventListener("pointerup", (up) => {
      if (up.pointerId !== event.pointerId) return;
      end();
      if (!moving) return;
      // The click that follows must not open the link under the pointer.
      const swallow = (click: MouseEvent) => {
        click.preventDefault();
        click.stopPropagation();
      };
      window.addEventListener("click", swallow, { capture: true, once: true });
      setTimeout(() => window.removeEventListener("click", swallow, { capture: true }));
      if (target) onDrop(id, target);
    }, { signal });
    window.addEventListener("pointercancel", end, { signal });
    window.addEventListener("keydown", (key) => key.key === "Escape" && end(), { signal });
  }

  return { board, drag, start };
}
