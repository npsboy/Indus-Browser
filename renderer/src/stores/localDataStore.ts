import { create } from "zustand";
import { IS_INCOGNITO } from "../lib/windowConfig";

// Downloads, bookmarks and memory notes live in main (src/localStores.ts). These are the
// window's copies, kept current by `*:changed` events. Incognito windows hold none.

type LocalData = {
  downloads: DownloadRecord[];
  bookmarks: Bookmark[];
  memory: MemoryNote[];
  shortcuts: ShortcutRecord[];
};

export const useLocalData = create<LocalData>(() => ({ downloads: [], bookmarks: [], memory: [], shortcuts: [] }));
const set = useLocalData.setState;

if (!IS_INCOGNITO && window.api) {
  const api = window.api;
  void api.downloads.list().then((downloads) => set({ downloads: [...downloads] })).catch(() => {});
  void api.bookmarks.list().then((bookmarks) => set({ bookmarks: [...bookmarks] })).catch(() => {});
  void api.shortcuts.list().then((shortcuts) => set({ shortcuts: [...shortcuts] })).catch(() => {});
  void api.memory.list().then((memory) => set({ memory: [...memory] })).catch(() => {});

  const offs = [
    api.shortcuts.onChanged((shortcuts) => set({ shortcuts: [...shortcuts] })),
    api.downloads.onChanged((change) =>
      set((s) => {
        if (change.type === "reset") return { downloads: change.records };
        if (change.type === "remove") return { downloads: s.downloads.filter((d) => d.id !== change.id) };
        const known = s.downloads.some((d) => d.id === change.record.id);
        return { downloads: known ? s.downloads.map((d) => (d.id === change.record.id ? change.record : d)) : [change.record, ...s.downloads] };
      })),
    api.bookmarks.onChanged((change) =>
      set((s) => {
        if (change.type === "remove") return { bookmarks: s.bookmarks.filter((b) => b.id !== change.id) };
        if (change.type === "add") return { bookmarks: [change.bookmark, ...s.bookmarks.filter((b) => b.id !== change.bookmark.id)] };
        return { bookmarks: s.bookmarks.map((b) => (b.id === change.bookmark.id ? change.bookmark : b)) };
      })),
    api.memory.onChanged((change) =>
      set((s) => {
        if (change.type === "clear") return { memory: [] };
        if (change.type === "remove") return { memory: s.memory.filter((n) => n.id !== change.id) };
        if (change.type === "add") return { memory: [change.note, ...s.memory.filter((n) => n.id !== change.note.id)] };
        return { memory: s.memory.map((n) => (n.id === change.note.id ? change.note : n)) };
      })),
  ];
  import.meta.hot?.dispose(() => offs.forEach((off) => off()));
}

export const findBookmark = (url: string) => useLocalData.getState().bookmarks.find((b) => b.url === url);

/** Bookmarks the page, or removes the bookmark if it already is one. Returns whether it is now bookmarked. */
export function toggleBookmark(url: string, title: string): boolean {
  const existing = findBookmark(url);
  if (existing) {
    window.api?.bookmarks.remove(existing.id);
    return false;
  }
  void window.api?.bookmarks.add(url, title);
  return true;
}
