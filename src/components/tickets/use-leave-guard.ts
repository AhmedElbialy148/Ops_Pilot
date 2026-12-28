import { useEffect } from "react";

const QUESTION = "Your changes to this ticket are not saved. Leave anyway?";

/** Asks before unsaved text is lost: by closing or reloading the page, by a link, or by the Back button. */
export function useLeaveGuard(unsaved: boolean) {
  useEffect(() => {
    if (!unsaved) return;
    const listening = new AbortController();
    const { signal } = listening;
    window.addEventListener("beforeunload", (event) => event.preventDefault(), { signal });
    // Before Next.js sees the click.
    window.addEventListener("click", (event) => {
      const link = (event.target as Element).closest?.("a[href]") as HTMLAnchorElement | null;
      if (!link || event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
      const to = new URL(link.href);
      if (link.target === "_blank" || to.pathname === location.pathname) return;
      if (window.confirm(QUESTION)) return;
      event.preventDefault();
      event.stopPropagation();
    }, { signal, capture: true });
    // The Back button inside the app. Browsers without this interface leave without a question.
    const navigation = (window as unknown as { navigation?: EventTarget }).navigation;
    navigation?.addEventListener("navigate", (event) => {
      if ((event as Event & { navigationType: string }).navigationType !== "traverse" || !event.cancelable) return;
      if (!window.confirm(QUESTION)) event.preventDefault();
    }, { signal });
    return () => listening.abort();
  }, [unsaved]);
}
