// Indus's own pages (indus://...): drawn by this UI, never loaded in a page view.

export const NEW_TAB_URL = "indus://newtab";
export const HISTORY_URL = "indus://history";
export const COOKIES_URL = "indus://cookies";
export const SETTINGS_URL = "indus://settings";
export const CLEAR_DATA_URL = "indus://settings#clear";
export const CHAT_URL = "indus://chat";
export const DOWNLOADS_URL = "indus://downloads";
export const BOOKMARKS_URL = "indus://bookmarks";

export const isNewTabUrl = (url: string) => url === NEW_TAB_URL;
export const isChatUrl = (url: string) => url.startsWith(CHAT_URL);
export const isHistoryUrl = (url: string) => url === HISTORY_URL;
export const isCookiesUrl = (url: string) => url.startsWith(COOKIES_URL);
export const isSettingsUrl = (url: string) => url === SETTINGS_URL || url.startsWith(`${SETTINGS_URL}#`);
export const isDownloadsUrl = (url: string) => url === DOWNLOADS_URL;
export const isBookmarksUrl = (url: string) => url === BOOKMARKS_URL;

export function isInternalUrl(url: string) {
  return isNewTabUrl(url) || isChatUrl(url) || isHistoryUrl(url) || isCookiesUrl(url) || isSettingsUrl(url) || isDownloadsUrl(url) || isBookmarksUrl(url);
}

export function tabDisplayTitle(tab: { url: string; title?: string }) {
  if (isNewTabUrl(tab.url)) return "New Tab";
  if (isHistoryUrl(tab.url)) return "History";
  if (isCookiesUrl(tab.url)) return "Cookies and site data";
  if (isSettingsUrl(tab.url)) return "Settings";
  if (isDownloadsUrl(tab.url)) return "Downloads";
  if (isBookmarksUrl(tab.url)) return "Bookmarks";
  return tab.title || tab.url.replace(/^https?:\/\/(www\.)?/, "").split("/")[0];
}
