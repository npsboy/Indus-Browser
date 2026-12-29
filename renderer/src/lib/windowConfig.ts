// This window's identity, fixed for its lifetime (main.ts createWindow).
// Incognito windows browse in an in-memory partition, record no history and
// keep their tabs only for the life of the window.
export const WINDOW_CONFIG = window.api?.windowConfig ?? { incognito: false, partition: "persist:indus-browser" };
export const IS_INCOGNITO = WINDOW_CONFIG.incognito;

/** Which window controls to draw (and how much room they take in the tab strip). */
export const PLATFORM: "win32" | "darwin" | "linux" = (() => {
  const userAgent = window.navigator.userAgent.toLowerCase();
  if (userAgent.indexOf("mac") !== -1) return "darwin";
  if (userAgent.indexOf("linux") !== -1) return "linux";
  return "win32";
})();
