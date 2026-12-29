import { create } from "zustand";
import { focusUiElement } from "../lib/overlayDocs";
import { isNewTabUrl } from "../lib/internalUrls";
import { getActiveTab, useTabsStore } from "./tabsStore";

// The address bar (omnibox): what it shows, and whether it is being edited.

export type OmniboxSuggestion = {
  kind: "search" | "url" | "history" | "tab" | "bookmark";
  label: string;
  detail?: string;
  url: string;
  tabId?: string;
};

type OmniboxStore = {
  value: string;
  focused: boolean;
  suggestions: OmniboxSuggestion[];
  selectedSuggestion: number;
  /** Greyed-out inline completion shown after the typed text; Tab accepts it. */
  ghostSuffix: string;
};

/**
 * A tab was just opened and brought to the front, but main hasn't said so yet: until it does,
 * the store's "active tab" is still the previous one, and anything that re-reads the address
 * from it (a state update for another tab, the omnibox losing focus) would flash the previous
 * tab's URL. The guard answers with the new tab's address meanwhile.
 */
const addressGuard: { tabId: string | null; address: string; timer: number | undefined } = { tabId: null, address: "", timer: undefined };

export function guardAddressForNewTab(tabId: string, address: string) {
  window.clearTimeout(addressGuard.timer);
  addressGuard.tabId = tabId;
  addressGuard.address = address;
  // Never stuck: main answers within a moment, but a lost message mustn't freeze the bar.
  addressGuard.timer = window.setTimeout(() => { addressGuard.tabId = null; }, 1500);
}

/** What the address bar shows for the active tab when it isn't being edited. */
export function activeTabAddress() {
  const activeTab = getActiveTab();
  if (addressGuard.tabId) {
    if (activeTab?.id !== addressGuard.tabId) return addressGuard.address;
    window.clearTimeout(addressGuard.timer);
    addressGuard.tabId = null;
  }
  return !activeTab || isNewTabUrl(activeTab.url) ? "" : activeTab.url;
}

export const useOmniboxStore = create<OmniboxStore>(() => ({
  value: activeTabAddress(),
  focused: false,
  suggestions: [],
  selectedSuggestion: -1,
  ghostSuffix: "",
}));

/**
 * Editing state that isn't drawn: kept outside React state so handlers see it at once.
 * `focused` mirrors the store's flag synchronously; `typed` is what the user actually typed,
 * restored when arrowing back out of the suggestions; `skipRevertOnBlur` keeps a submitted
 * value when the input blurs; `selectAllOnFocus` asks the next focus to select the URL.
 */
export const omniboxEditing = { focused: false, typed: "", skipRevertOnBlur: false, selectAllOnFocus: false };

let addressInput: HTMLInputElement | null = null;
/** The omnibox's <input> (Omnibox registers it). */
export function registerAddressInput(el: HTMLInputElement | null) {
  addressInput = el;
}
export const getAddressInput = () => addressInput;

export function setAddressBarValue(value: string) {
  useOmniboxStore.setState({ value });
}

export function focusAddressBar(selectAll: boolean) {
  const input = addressInput;
  if (!input) return;
  if (document.activeElement === input && document.hasFocus()) {
    if (selectAll) input.select();
    return;
  }
  omniboxEditing.selectAllOnFocus = selectAll;
  // The keyboard may be in a page view: main gives it to the UI first.
  focusUiElement(input);
}

/** Editing in the omnibox ends (focus moved elsewhere in the UI, or into a page). */
export function leaveAddressBar() {
  if (!omniboxEditing.focused) return;
  omniboxEditing.focused = false;
  useOmniboxStore.setState({ focused: false, suggestions: [], selectedSuggestion: -1, ghostSuffix: "" });
  // Leaving the omnibox throws away an unsubmitted edit instead of navigating to it.
  if (omniboxEditing.skipRevertOnBlur) {
    omniboxEditing.skipRevertOnBlur = false;
    return;
  }
  setAddressBarValue(activeTabAddress());
}

// While it isn't being edited, the address bar follows the active tab.
const off = useTabsStore.subscribe((state, prev) => {
  if (state.tabsState.tabs === prev.tabsState.tabs || omniboxEditing.focused) return;
  if (getActiveTab()) setAddressBarValue(activeTabAddress());
});
import.meta.hot?.dispose(off);
