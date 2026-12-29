// What the address bar suggests while you type: the search / URL itself, open tabs, then
// history matches; plus the inline completion from history.
import type { HistoryEntry } from "../pages/HistoryPage";
import { isInternalUrl } from "./internalUrls";
import { formatDisplayUrl, looksLikeUrl, searchEngineLabel, toNavigableUrl, webSearchUrl } from "./url";
import { getTabs, isClosing } from "../stores/tabsStore";
import { getHistory } from "../stores/historyStore";
import { useLocalData } from "../stores/localDataStore";
import type { OmniboxSuggestion } from "../stores/omniboxStore";

/** Remainder of the best history match for `typed` ("git" -> "hub.com"), or "". */
export function ghostCompletion(typed: string): string {
  const lower = typed.toLowerCase();
  if (!lower || /\s/.test(lower)) return "";
  for (const entry of getHistory()) {
    const display = formatDisplayUrl(entry.url);
    if (!display.toLowerCase().startsWith(lower)) continue;
    const boundary = display.indexOf("/", lower.length);
    const rest = display.slice(typed.length, boundary === -1 ? undefined : boundary);
    if (rest) return rest;
  }
  return "";
}

export function computeSuggestions(typed: string): OmniboxSuggestion[] {
  const query = typed.trim();
  if (!query) return [];
  const lower = query.toLowerCase();
  const out: OmniboxSuggestion[] = [];

  if (looksLikeUrl(query)) {
    out.push({ kind: "url", label: formatDisplayUrl(toNavigableUrl(query)!), url: toNavigableUrl(query)! });
  } else {
    out.push({ kind: "search", label: query, detail: searchEngineLabel(), url: webSearchUrl(query) });
  }

  const seen = new Set(out.map((s) => s.url));

  getTabs()
    .filter((t) => !t.isActive && !isInternalUrl(t.url) && !isClosing(t.id))
    .filter((t) => (t.title ?? "").toLowerCase().includes(lower) || formatDisplayUrl(t.url).toLowerCase().includes(lower))
    .slice(0, 2)
    .forEach((t) => {
      out.push({ kind: "tab", label: t.title || formatDisplayUrl(t.url), detail: "Switch to this tab", url: t.url, tabId: t.id });
      seen.add(t.url);
    });

  useLocalData.getState().bookmarks
    .filter((b) => !seen.has(b.url) && (b.title.toLowerCase().includes(lower) || formatDisplayUrl(b.url).toLowerCase().includes(lower)))
    .slice(0, 3)
    .forEach((b) => {
      out.push({ kind: "bookmark", label: b.title, detail: formatDisplayUrl(b.url), url: b.url });
      seen.add(b.url);
    });

  const scored: { entry: HistoryEntry; score: number }[] = [];
  for (const entry of getHistory()) {
    if (seen.has(entry.url)) continue;
    seen.add(entry.url);
    const display = formatDisplayUrl(entry.url).toLowerCase();
    const title = (entry.title ?? "").toLowerCase();
    const score = display.startsWith(lower) ? 3 : display.includes(lower) ? 2 : title.includes(lower) ? 1 : 0;
    if (score) scored.push({ entry, score });
    if (scored.length >= 60) break;
  }
  scored
    .sort((a, b) => b.score - a.score) // stable: keeps recency order within a score
    .slice(0, 5)
    .forEach(({ entry }) =>
      out.push({
        kind: "history",
        label: entry.title && entry.title !== entry.url ? entry.title : formatDisplayUrl(entry.url),
        detail: formatDisplayUrl(entry.url),
        url: entry.url,
      })
    );

  if (out[0].kind === "url" && !/[/:]/.test(query)) {
    out.push({ kind: "search", label: query, detail: searchEngineLabel(), url: webSearchUrl(query) });
  }
  return out.slice(0, 8);
}
