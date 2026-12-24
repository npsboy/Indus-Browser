import { randomUUID } from "crypto";

/**
 * Key of the agent's page hooks (click-listener + closed-shadow-root records, see guestPreload.ts).
 * The hooks live on the page's window under `Symbol.for(AGENT_HOOKS_KEY)` instead of a fixed
 * global name, so a site has no well-known name to look them up by. A new random key is made
 * per app launch and handed to every guest (all frames) as a command-line switch, which the
 * sandboxed guest preload reads from `process.argv`; the labeler scripts, built in main, use the
 * same key. (A preload-exposed getter was considered, but `contextBridge.exposeInMainWorld`
 * only takes a string name, which would bring back a fixed global.)
 */
export const AGENT_HOOKS_KEY = `indus-hooks-${randomUUID()}`;

/** Command-line switch carrying the key to guest renderers. */
export const AGENT_HOOKS_SWITCH = "--indus-agent-hooks-key=";

/** In-page JS expression that evaluates to the hooks object, or null if the preload didn't install it. */
export const AGENT_HOOKS_EXPR = `(window[Symbol.for(${JSON.stringify(AGENT_HOOKS_KEY)})] || null)`;

/** The same lookup as a JS function source `(w) => hooks`, for scripts that run per frame (safety/pageScan.ts `hooksAccessor`). */
export const AGENT_HOOKS_ACCESSOR = `(w) => (w[Symbol.for(${JSON.stringify(AGENT_HOOKS_KEY)})] || null)`;
