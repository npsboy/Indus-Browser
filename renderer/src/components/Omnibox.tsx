import { useLayoutEffect, type ChangeEvent, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { OverlayPortal } from "../lib/overlay";
import SiteInfo from "./SiteInfo";
import ZoomBubble from "./ZoomBubble";
import { isInternalUrl, isNewTabUrl } from "../lib/internalUrls";
import { formatDisplayUrl, searchEngineName, toNavigableUrl } from "../lib/url";
import { computeSuggestions, ghostCompletion } from "../lib/omniboxSuggestions";
import { activateTab, addTab, focusTabContent, navigateActiveTabToUrl, reloadActiveTab } from "../lib/tabActions";
import {
  activeTabAddress, focusAddressBar, getAddressInput, leaveAddressBar, omniboxEditing, registerAddressInput, setAddressBarValue, useOmniboxStore,
  type OmniboxSuggestion,
} from "../stores/omniboxStore";
import { useSettingsStore } from "../stores/settingsStore";
import { getActiveTab, useTabsStore } from "../stores/tabsStore";
import { toggleBookmark, useLocalData } from "../stores/localDataStore";
import { IS_INCOGNITO } from "../lib/windowConfig";

const set = useOmniboxStore.setState;

/** The address bar: site button, the input with inline completion, zoom chip, suggestions. */
export default function Omnibox() {
  const value = useOmniboxStore((s) => s.value);
  const focused = useOmniboxStore((s) => s.focused);
  const suggestions = useOmniboxStore((s) => s.suggestions);
  const selectedSuggestion = useOmniboxStore((s) => s.selectedSuggestion);
  const ghostSuffix = useOmniboxStore((s) => s.ghostSuffix);
  const searchEngine = useSettingsStore((s) => s.settings?.searchEngine);
  const showSuggestions = focused && suggestions.length > 0;
  const activeTab = useTabsStore((s) => s.tabsState.tabs.find((t) => t.isActive));
  const bookmarked = useLocalData((s) => !!activeTab && s.bookmarks.some((b) => b.url === activeTab.url));
  const canBookmark = !IS_INCOGNITO && !!activeTab && !isInternalUrl(activeTab.url);

  // Selection has to be applied after React swaps the elided display URL for
  // the full one, or it's lost when the value changes.
  useLayoutEffect(() => {
    if (focused && omniboxEditing.selectAllOnFocus) {
      omniboxEditing.selectAllOnFocus = false;
      getAddressInput()?.select();
    }
  }, [focused]);

  function handleAddressChange(e: ChangeEvent<HTMLInputElement>) {
    const typed = e.target.value;
    omniboxEditing.typed = typed;
    const inputType = (e.nativeEvent as InputEvent).inputType ?? "";
    const atEnd = e.target.selectionStart === typed.length;
    set({
      // Suggestions only appear in the dropdown; the input keeps exactly what was typed.
      value: typed,
      ghostSuffix: !inputType.startsWith("delete") && atEnd ? ghostCompletion(typed) : "",
      suggestions: computeSuggestions(typed),
      selectedSuggestion: -1,
    });
  }

  function commitAddress(suggestion: OmniboxSuggestion | null, rawValue: string, inNewTab = false) {
    set({ suggestions: [], selectedSuggestion: -1 });

    if (suggestion?.kind === "tab" && suggestion.tabId) {
      omniboxEditing.skipRevertOnBlur = false;
      getAddressInput()?.blur();
      activateTab(suggestion.tabId);
      return;
    }

    const url = suggestion ? suggestion.url : toNavigableUrl(rawValue);
    if (!url) return;
    omniboxEditing.skipRevertOnBlur = true;
    getAddressInput()?.blur();

    if (inNewTab) {
      setAddressBarValue(activeTabAddress());
      addTab(url);
      return;
    }

    const activeTab = getActiveTab();
    if (activeTab && activeTab.url === url && !isInternalUrl(url)) {
      setAddressBarValue(url);
      reloadActiveTab();
      return;
    }

    navigateActiveTabToUrl(url, true);
  }

  function handleAddressKeyDown(e: ReactKeyboardEvent<HTMLInputElement>) {
    const input = e.currentTarget;
    const caretAtEnd = input.selectionStart === input.value.length && input.selectionEnd === input.value.length;
    if (ghostSuffix && selectedSuggestion === -1 && !e.shiftKey && (e.key === "Tab" || ((e.key === "ArrowRight" || e.key === "End") && caretAtEnd))) {
      e.preventDefault();
      const accepted = input.value + ghostSuffix;
      omniboxEditing.typed = accepted;
      set({ value: accepted, ghostSuffix: "", suggestions: computeSuggestions(accepted) });
      return;
    }
    if (e.key !== "Shift" && e.key !== "Control" && e.key !== "Alt" && e.key !== "Meta") {
      // Anything else that moves the caret or picks a suggestion drops the hint.
      if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Escape" || e.key === "Enter" || e.key === "ArrowLeft" || e.key === "Home") set({ ghostSuffix: "" });
    }
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (suggestions.length === 0) return;
      e.preventDefault();
      let next = selectedSuggestion + (e.key === "ArrowDown" ? 1 : -1);
      if (next < -1) next = suggestions.length - 1;
      if (next >= suggestions.length) next = -1;
      const s = suggestions[next];
      set({ selectedSuggestion: next, value: next === -1 ? omniboxEditing.typed : s.kind === "search" ? s.label : s.url });
      return;
    }

    if (e.key === "Enter") {
      e.preventDefault();
      commitAddress(selectedSuggestion >= 0 ? suggestions[selectedSuggestion] : null, e.currentTarget.value, e.altKey);
      return;
    }

    if (e.key === "Escape") {
      e.preventDefault();
      const original = activeTabAddress();
      if (suggestions.length > 0 || input.value !== original) {
        // First Escape: throw away the edit (like Chrome) and select the URL.
        set({ suggestions: [], selectedSuggestion: -1, value: original });
        window.requestAnimationFrame(() => input.select());
      } else {
        input.blur();
        const activeTab = getActiveTab();
        if (activeTab && !isNewTabUrl(activeTab.url)) focusTabContent(activeTab.id);
      }
    }
  }

  return (
    <div
      className={`address-bar${focused ? " focused" : ""}${showSuggestions ? " with-suggestions" : ""}`}
      onMouseDown={(e) => {
        // Clicking the bar's padding should focus the input too.
        if (e.target === e.currentTarget) {
          e.preventDefault();
          focusAddressBar(true);
        }
      }}
    >
      <SiteInfo addressFocused={focused} />

      <div className="address-input-wrap">
        {ghostSuffix && focused && (
          <div className="address-ghost" aria-hidden="true">
            <span className="address-ghost-typed">{value}</span>
            <span className="address-ghost-suffix">{ghostSuffix}</span>
          </div>
        )}
        <input
          ref={registerAddressInput}
          type="text"
          value={focused ? value : formatDisplayUrl(value)}
          placeholder={`Search ${searchEngineName(searchEngine)} or type a URL`}
          spellCheck={false}
          autoComplete="off"
          onChange={handleAddressChange}
          className="address-input"
          onMouseDown={(e) => {
            // First click selects the whole URL, like Chrome; later clicks place the caret.
            if (document.activeElement !== e.currentTarget) {
              e.preventDefault();
              focusAddressBar(true);
            }
          }}
          onFocus={() => {
            omniboxEditing.focused = true;
            set({ focused: true });
            omniboxEditing.typed = value;
          }}
          onBlur={(e) => {
            // The window lost focus with the omnibox still focused: to an overlay (a
            // suggestion click), another app, or a page. Only a page ends editing, and that
            // arrives as tabs:event "page-focus" (leaveAddressBar).
            if (document.activeElement === e.currentTarget) return;
            leaveAddressBar();
          }}
          onKeyDown={handleAddressKeyDown}
        />
      </div>

      <ZoomBubble addressFocused={focused} />

      {canBookmark && !focused && (
        <button
          type="button"
          className={`address-star${bookmarked ? " on" : ""}`}
          title={bookmarked ? "Remove bookmark (Ctrl+D)" : "Bookmark this page (Ctrl+D)"}
          aria-label={bookmarked ? "Remove bookmark" : "Bookmark this page"}
          onMouseDown={(e) => e.preventDefault()}
          onClick={() => activeTab && toggleBookmark(activeTab.url, activeTab.title || activeTab.url)}
        >
          <span className="material-symbols-outlined" style={{ fontVariationSettings: `"FILL" ${bookmarked ? 1 : 0}` }}>star</span>
        </button>
      )}

      {showSuggestions && (
        <OverlayPortal slot="omnibox" margin={{ top: 0, right: 34, bottom: 50, left: 34 }}>
        <div className="omnibox-suggestions" role="listbox" onMouseDown={(e) => e.preventDefault()}>
          {suggestions.map((s, i) => (
            <div
              key={`${s.kind}-${s.url}-${i}`}
              role="option"
              aria-selected={i === selectedSuggestion}
              className={`omnibox-suggestion${i === selectedSuggestion ? " selected" : ""}`}
              onMouseEnter={() => set({ selectedSuggestion: i })}
              onClick={(e) => commitAddress(s, s.url, e.altKey)}
            >
              <span className="material-symbols-outlined omnibox-suggestion-icon">
                {s.kind === "search" ? "search" : s.kind === "tab" ? "tab" : s.kind === "history" ? "history" : s.kind === "bookmark" ? "star" : "public"}
              </span>
              <span className="omnibox-suggestion-label">{s.label}</span>
              {s.detail && <span className="omnibox-suggestion-detail">{s.kind === "search" || s.kind === "tab" ? `— ${s.detail}` : s.detail}</span>}
            </div>
          ))}
        </div>
        </OverlayPortal>
      )}
    </div>
  );
}
