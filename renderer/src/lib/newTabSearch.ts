// The new tab page's search box: a web search, or (asked of the AI router) a question that
// opens the full-page chat.
import { CHAT_URL } from "./internalUrls";
import { parseSearchRoute, withTimeout, type ApiResponse } from "./searchRoute";
import { looksLikeUrl, toNavigableUrl, webSearchUrl } from "./url";
import { IS_INCOGNITO } from "./windowConfig";
import { navigateActiveTabToUrl } from "./tabActions";
import { useChromeStore } from "../stores/chromeStore";

// Lets the new tab page fade out before it is swapped for the destination.
async function playNewTabExit() {
  useChromeStore.setState({ newTabLeaving: true });
  await new Promise((resolve) => window.setTimeout(resolve, 220));
  useChromeStore.setState({ newTabLeaving: false });
}

export async function handleNewTabSearch(query: string) {
  useChromeStore.setState({ newTabRoutingError: null });
  // Incognito skips the AI router, which would send the query to the backend.
  if (IS_INCOGNITO) {
    navigateActiveTabToUrl(looksLikeUrl(query) ? toNavigableUrl(query) ?? webSearchUrl(query) : webSearchUrl(query));
    return;
  }
  try {
    const searchRouteRequest = window.api?.searchRouteRequest?.(query);
    if (!searchRouteRequest) {
      navigateActiveTabToUrl(webSearchUrl(query));
      return;
    }

    const response = await withTimeout<ApiResponse>(searchRouteRequest, 2000);
    const route = !response?.error ? parseSearchRoute(response?.data) : null;
    await playNewTabExit();

    if (route?.routing === "web-search") {
      navigateActiveTabToUrl(webSearchUrl(query));
      return;
    }

    const chatUrl = new URL(CHAT_URL);
    chatUrl.searchParams.set("q", query);
    if (route?.chatTitle?.trim()) {
      chatUrl.searchParams.set("title", route.chatTitle.trim());
    }
    navigateActiveTabToUrl(chatUrl.toString());
  } catch (error) {
    console.error("Search route failed", error);
    useChromeStore.setState({ newTabRoutingError: "Couldn't reach the AI router — showing a web search instead." });
    window.setTimeout(() => useChromeStore.setState({ newTabRoutingError: null }), 4000);
    navigateActiveTabToUrl(webSearchUrl(query));
  }
}
