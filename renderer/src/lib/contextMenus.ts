// The tab strip's and the pages' right-click menus (drawn by ContextMenu in an overlay).
import type { MouseEvent as ReactMouseEvent } from "react";
import type { MenuItem } from "../components/ContextMenu";
import { NEW_TAB_URL, isInternalUrl } from "./internalUrls";
import { searchEngineName, webSearchUrl } from "./url";
import { IS_INCOGNITO } from "./windowConfig";
import {
  GROUP_COLORS, addTab, addTabToNewGroup, closeGroup, closeOtherTabs, closeTab, goBack, goForward, groupColorHex, groupLabel, newTabInGroup,
  navigateTabToUrl, openDevToolsForTab, otherGroups, renameGroup, reopenClosedTab, toggleGroupCollapsed, toggleTabMuted,
} from "./tabActions";
import { getLiveTabs, getTabs, useTabsStore, type Tab } from "../stores/tabsStore";
import { useChromeStore } from "../stores/chromeStore";

const SEPARATOR: MenuItem = { type: "separator" };

export function openTabContextMenu(e: ReactMouseEvent, tab: Tab) {
  e.preventDefault();
  e.stopPropagation();
  const live = getLiveTabs();
  const index = live.findIndex((t) => t.id === tab.id);
  const hasPage = !isInternalUrl(tab.url);
  const muted = tab.muted;
  const { closedCount } = useTabsStore.getState().tabsState;
  useChromeStore.setState({
    contextMenu: {
      x: e.clientX,
      y: e.clientY,
      items: [
        { label: "New tab to the right", icon: "add", onSelect: () => addTab(NEW_TAB_URL, { openerId: tab.id }) },
        SEPARATOR,
        { label: "Add to new group", icon: "tab_group", onSelect: () => addTabToNewGroup(tab.id) },
        ...otherGroups(tab).map((g): MenuItem => ({
          label: `Add to ${groupLabel(g)}`,
          color: groupColorHex(g.color),
          onSelect: () => window.api?.tabs.groupAdd(tab.id, g.id),
        })),
        ...(tab.groupId ? [{ label: "Remove from group", icon: "tab_close", onSelect: () => window.api?.tabs.groupRemove(tab.id) } as MenuItem] : []),
        SEPARATOR,
        { label: "Reload", icon: "refresh", shortcut: "Ctrl+R", disabled: !hasPage, onSelect: () => window.api?.tabs.reload(tab.id) },
        { label: "Duplicate", icon: "tab_duplicate", onSelect: () => addTab(tab.url, { openerId: tab.id }) },
        { label: muted ? "Unmute tab" : "Mute tab", icon: muted ? "volume_up" : "volume_off", disabled: !hasPage, onSelect: () => toggleTabMuted(tab.id) },
        SEPARATOR,
        { label: "Close", icon: "close", shortcut: "Ctrl+W", onSelect: () => closeTab(tab.id) },
        { label: "Close other tabs", disabled: live.length <= 1, onSelect: () => closeOtherTabs(tab.id) },
        { label: "Close tabs to the right", disabled: index === live.length - 1, onSelect: () => closeOtherTabs(tab.id, true) },
        SEPARATOR,
        { label: "Reopen closed tab", icon: "undo", shortcut: "Ctrl+Shift+T", disabled: closedCount === 0, onSelect: reopenClosedTab },
      ],
    },
  });
}

/** Right-click on a group's chip. */
export function openGroupContextMenu(e: ReactMouseEvent, group: TabGroup) {
  e.preventDefault();
  e.stopPropagation();
  useChromeStore.setState({
    contextMenu: {
      x: e.clientX,
      y: e.clientY,
      items: [
        { label: "Rename group", icon: "edit", onSelect: () => renameGroup(group.id) },
        { type: "swatches", colors: GROUP_COLORS, current: group.color, onPick: (color) => window.api?.tabs.groupUpdate(group.id, { color: color as TabGroupColor }) },
        SEPARATOR,
        { label: "New tab in group", icon: "add", onSelect: () => newTabInGroup(group) },
        { label: group.collapsed ? "Expand group" : "Collapse group", icon: group.collapsed ? "unfold_more" : "unfold_less", onSelect: () => toggleGroupCollapsed(group) },
        SEPARATOR,
        { label: "Ungroup", icon: "tab_unselected", onSelect: () => window.api?.tabs.groupUngroup(group.id) },
        { label: "Close group", icon: "close", danger: true, onSelect: () => closeGroup(group.id) },
      ],
    },
  });
}

export function openPageContextMenu(tabId: string, params: PageContextMenuParams) {
  // x/y are page coordinates (what inspectElement / copyImageAt expect); the menu
  // itself goes where the page view sits in the window.
  const { x, y } = params;
  const tab = getTabs().find((t) => t.id === tabId);
  const page = (command: string, arg?: unknown) => () => window.api?.tabs.pageCommand(tabId, command, arg);
  const copy = (text: string) => window.api?.writeClipboardText(text);
  const items: MenuItem[] = [];
  const targetLang = (navigator.language || "en").split("-")[0];
  const pageUrl = tab?.history[tab.historyIndex] ?? "";

  const linkURL: string = params.linkURL || "";
  const srcURL: string = params.srcURL || "";
  const selection: string = (params.selectionText || "").trim();
  const isImage = params.mediaType === "image" && srcURL;

  if (linkURL) {
    items.push(
      { label: "Open link in new tab", icon: "open_in_new", onSelect: () => addTab(linkURL, { background: true, openerId: tabId }) },
      ...(IS_INCOGNITO
        ? []
        : [{ label: "Open link in incognito window", icon: "domino_mask", onSelect: () => window.api?.openIncognitoWindow(linkURL) }]),
      { label: "Copy link address", icon: "link", onSelect: () => copy(linkURL) },
      SEPARATOR
    );
  }

  if (isImage) {
    items.push(
      { label: "Open image in new tab", icon: "image", onSelect: () => addTab(srcURL, { background: true, openerId: tabId }) },
      { label: "Save image as…", icon: "download", onSelect: page("downloadURL", srcURL) },
      { label: "Copy image", icon: "content_copy", onSelect: page("copyImageAt", { x, y }) },
      { label: "Copy image address", icon: "link", onSelect: () => copy(srcURL) },
      SEPARATOR
    );
  }

  if (params.isEditable) {
    const suggestions: string[] = (params.dictionarySuggestions ?? []).slice(0, 4);
    suggestions.forEach((word) => items.push({ label: word, icon: "spellcheck", onSelect: page("replaceMisspelling", word) }));
    if (suggestions.length) items.push(SEPARATOR);
    const flags: Partial<PageContextMenuParams["editFlags"]> = params.editFlags ?? {};
    items.push(
      { label: "Undo", icon: "undo", shortcut: "Ctrl+Z", disabled: !flags.canUndo, onSelect: page("undo") },
      { label: "Redo", icon: "redo", shortcut: "Ctrl+Y", disabled: !flags.canRedo, onSelect: page("redo") },
      SEPARATOR,
      { label: "Cut", icon: "content_cut", shortcut: "Ctrl+X", disabled: !flags.canCut, onSelect: page("cut") },
      { label: "Copy", icon: "content_copy", shortcut: "Ctrl+C", disabled: !flags.canCopy, onSelect: page("copy") },
      { label: "Paste", icon: "content_paste", shortcut: "Ctrl+V", disabled: !flags.canPaste, onSelect: page("paste") },
      { label: "Select all", icon: "select_all", shortcut: "Ctrl+A", disabled: !flags.canSelectAll, onSelect: page("selectAll") },
      SEPARATOR
    );
  } else if (selection) {
    const preview = selection.length > 28 ? `${selection.slice(0, 28)}…` : selection;
    items.push(
      { label: "Copy", icon: "content_copy", shortcut: "Ctrl+C", onSelect: page("copy") },
      { label: `Search ${searchEngineName()} for “${preview}”`, icon: "search", onSelect: () => addTab(webSearchUrl(selection), { openerId: tabId }) },
      { label: "Translate selection", icon: "translate", onSelect: () => useChromeStore.setState({ translatePopup: { x: x + params.viewX, y: y + params.viewY, text: selection, target: targetLang, tabId, pageUrl } }) },
      SEPARATOR
    );
  }

  if (!linkURL && !isImage && !params.isEditable && !selection) {
    items.push(
      { label: "Back", icon: "arrow_back", shortcut: "Alt+Left", disabled: !tab || tab.historyIndex <= 0, onSelect: goBack },
      { label: "Forward", icon: "arrow_forward", shortcut: "Alt+Right", disabled: !tab || tab.historyIndex >= tab.history.length - 1, onSelect: goForward },
      { label: "Reload", icon: "refresh", shortcut: "Ctrl+R", onSelect: () => window.api?.tabs.reload(tabId) },
      SEPARATOR,
      { label: "Translate page", icon: "translate", disabled: !pageUrl || isInternalUrl(pageUrl), onSelect: () => navigateTabToUrl(tabId, `https://translate.google.com/translate?sl=auto&tl=${targetLang}&u=${encodeURIComponent(pageUrl)}`) },
      { label: "Print…", icon: "print", onSelect: page("print") },
      SEPARATOR
    );
  }

  const { showMouseCoords } = useChromeStore.getState();
  items.push(
    { label: "Inspect", icon: "code", shortcut: "Ctrl+Shift+I", onSelect: () => openDevToolsForTab(tabId, { x, y }) },
    { label: showMouseCoords ? "Hide mouse coordinates" : "Show mouse coordinates", icon: "my_location", onSelect: () => useChromeStore.setState((s) => ({ showMouseCoords: !s.showMouseCoords })) }
  );

  useChromeStore.setState({ contextMenu: { x: x + params.viewX, y: y + params.viewY, items } });
}
