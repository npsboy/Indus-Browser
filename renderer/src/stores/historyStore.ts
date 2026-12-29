import { create } from "zustand";
import type { HistoryEntry } from "../pages/HistoryPage";
import { IS_INCOGNITO } from "../lib/windowConfig";
import { isInternalUrl } from "../lib/internalUrls";

// Browsing history lives in main (src/sessionStore.ts HistoryStore). This is the window's
// copy for the History page and the address bar, updated by `history:changed`. Incognito
// windows record none and show none.

type HistoryStore = { entries: HistoryEntry[] };

export const useHistoryStore = create<HistoryStore>(() => ({ entries: [] }));

export const getHistory = () => useHistoryStore.getState().entries;

if (!IS_INCOGNITO) {
  const set = useHistoryStore.setState;
  let cap = 3000;
  let cancelled = false;
  window.api?.history.list().then((result) => {
    if (cancelled) return;
    cap = result.cap;
    set({ entries: result.entries });
  }).catch(() => {});
  const off = window.api?.history.onChanged((change) => {
    if (change.type === "add") set((s) => ({ entries: [change.entry, ...s.entries].slice(0, cap) }));
    else if (change.type === "title") set((s) => (s.entries[0]?.url === change.url ? { entries: [{ ...s.entries[0], title: change.title }, ...s.entries.slice(1)] } : s));
    else if (change.type === "reset") set({ entries: change.entries });
    else set({ entries: [] });
  });
  import.meta.hot?.dispose(() => {
    cancelled = true;
    off?.();
  });
}

/** Records a visit (not for incognito windows or Indus's own pages). */
export function recordHistoryVisit(url: string) {
  if (IS_INCOGNITO || isInternalUrl(url)) return;
  window.api?.history.add(url);
}

/** A page's title, for its history entry (main names the newest entry if it is that page). */
export function recordHistoryTitle(url: string, title: string) {
  if (IS_INCOGNITO || !title) return;
  window.api?.history.setTitle(url, title);
}
