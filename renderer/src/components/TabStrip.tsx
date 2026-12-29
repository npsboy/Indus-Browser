import { useEffect, useLayoutEffect, useMemo, useRef, useState, type MouseEvent as ReactMouseEvent } from "react";
import logo from "../assets/logos/Logo-Orange.png";
import TabFavicon from "./TabFavicon";
import WindowControls from "./WindowControls";
import { NEW_TAB_URL, isInternalUrl, tabDisplayTitle } from "../lib/internalUrls";
import { formatDisplayUrl } from "../lib/url";
import { PLATFORM } from "../lib/windowConfig";
import { activateTab, addTab, closeTab, groupColorHex, renameGroup, toggleGroupCollapsed, toggleTabMuted } from "../lib/tabActions";
import { openGroupContextMenu, openTabContextMenu } from "../lib/contextMenus";
import { TAB_GAP, finishDragView, flashTab, getGroup, getLiveTabs, isClosing, showDragView, useTabsStore, type Tab } from "../stores/tabsStore";
import { OverlayPortal } from "../lib/overlay";
import { useSessionsStore } from "../stores/sessionsStore";

/** Room the strip keeps for padding, the new tab button and the window controls. */
const RESERVED_WIDTH = 20 + 32 + (PLATFORM === "darwin" ? 80 : PLATFORM === "win32" ? 150 : 0) + 20;

// ---- Group chip sizing (the strip needs the widths to size the tabs) -----------

let measureContext: CanvasRenderingContext2D | null = null;
const measured = new Map<string, number>();

function textWidth(text: string): number {
  const known = measured.get(text);
  if (known !== undefined) return known;
  measureContext ??= document.createElement("canvas").getContext("2d");
  let width = text.length * 7;
  if (measureContext) {
    measureContext.font = '600 12px "Segoe UI", sans-serif';
    width = measureContext.measureText(text).width;
  }
  measured.set(text, width);
  return width;
}

/** Tabs an agent's collapsed group keeps out of sight (shown as a stack behind its visible tab). */
function foldedCount(group: TabGroup, tabs: Tab[]): number {
  return group.sessionId && group.collapsed ? tabs.filter((t) => t.hidden).length : 0;
}

const STACK_W = 10;

function chipWidth(group: TabGroup): number {
  const name = group.name ? Math.min(140, Math.ceil(textWidth(group.name))) : 0;
  const icon = group.sessionId ? 16 : 0;
  const count = group.collapsed ? (group.sessionId ? 30 : 18) : 0;
  const parts = [icon, name, count].filter(Boolean);
  const content = parts.reduce((a, b) => a + b, 0) + Math.max(0, parts.length - 1) * 5;
  return Math.max(24, Math.ceil(content + (parts.length ? 18 : 6)));
}

type StripItem =
  | { kind: "tab"; tab: Tab }
  | { kind: "group"; group: TabGroup; tabs: Tab[] };

/** Loose tabs and group blocks, in strip order. */
function buildItems(tabs: Tab[], groups: TabGroup[]): StripItem[] {
  const byId = new Map(groups.map((g) => [g.id, g]));
  const items: StripItem[] = [];
  for (const tab of tabs) {
    const group = tab.groupId ? byId.get(tab.groupId) : undefined;
    const last = items[items.length - 1];
    if (!group) items.push({ kind: "tab", tab });
    else if (last?.kind === "group" && last.group.id === group.id) last.tabs.push(tab);
    else items.push({ kind: "group", group, tabs: [tab] });
  }
  return items;
}

/** The page's own x-translation of an element (a drag in progress). */
function currentShift(el: HTMLElement): number {
  const transform = getComputedStyle(el).transform;
  return !transform || transform === "none" ? 0 : new DOMMatrixReadOnly(transform).m41;
}

const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));
const centerOf = (el: Element) => {
  const r = el.getBoundingClientRect();
  return r.left + r.width / 2;
};

/** How long a dragged tab rests over a group before its list of tabs opens. */
const DWELL_MS = 120;
/** The drop list's geometry (px), mirrored in App.css. */
const LIST_ROW_H = 30;
const LIST_PAD = 4;
const LIST_GAP = 4;
const LIST_W = 250;

/** The drag in progress, so each render can put the dragged element back under the pointer. */
let activeDrag: { apply: () => void } | null = null;

/** The tab bar: tabs and tab groups (click, middle-click, drag to reorder, right-click), new tab, window controls. */
export default function TabStrip() {
  const tabs = useTabsStore((s) => s.tabsState.tabs);
  const groups = useTabsStore((s) => s.tabsState.groups);
  const closingIds = useTabsStore((s) => s.closingIds);
  const enteringIds = useTabsStore((s) => s.enteringIds);
  const flashTabs = useTabsStore((s) => s.flashTabs);
  const flashGroups = useTabsStore((s) => s.flashGroups);
  const tabWidth = useTabsStore((s) => s.tabWidth);
  const frozenTabWidth = useTabsStore((s) => s.frozenTabWidth);
  const draggingTab = useTabsStore((s) => s.dragging);
  const dropList = useTabsStore((s) => s.dropList);
  const effectiveTabWidth = frozenTabWidth ?? tabWidth;
  const barRef = useRef<HTMLDivElement>(null);

  const items = useMemo(() => buildItems(tabs, groups), [tabs, groups]);
  const liveVisibleCount = tabs.filter((t) => !t.hidden && !closingIds.has(t.id)).length;
  // Everything in the strip that isn't a tab: chips and the gaps they add.
  const chromeWidth = items.reduce((sum, i) => (i.kind === "group" ? sum + chipWidth(i.group) + TAB_GAP + (foldedCount(i.group, i.tabs) ? STACK_W + TAB_GAP : 0) : sum), 0);

  useEffect(() => {
    const calculateTabWidth = () => {
      const totalGaps = Math.max(0, liveVisibleCount - 1) * TAB_GAP;
      const availableWidth = window.innerWidth - RESERVED_WIDTH - totalGaps - chromeWidth;
      if (liveVisibleCount > 0) {
        const widthPerTab = availableWidth / liveVisibleCount;
        // Clamp: Max 240px, Min 24px (enough to always keep the favicon visible)
        useTabsStore.setState({ tabWidth: Math.min(240, Math.max(24, widthPerTab)) });
      }
    };

    calculateTabWidth();
    window.addEventListener("resize", calculateTabWidth);
    return () => window.removeEventListener("resize", calculateTabWidth);
  }, [liveVisibleCount, chromeWidth]);

  // A render may have remounted the dragged element: put it back under the pointer before paint.
  useLayoutEffect(() => {
    activeDrag?.apply();
  });

  // ---- Drag a tab -------------------------------------------------------------------
  // Everything happens locally until the drop (one message to main, no lag): the strip is
  // reordered as you go; a tab can leave its own group by being pulled out of it; and resting
  // on another group opens a vertical list of that group's tabs to drop into.
  function handleTabMouseDown(e: ReactMouseEvent, tab: Tab) {
    if (e.button === 1) {
      e.preventDefault(); // no autoscroll cursor; closing happens on auxclick
      return;
    }
    if (e.button !== 0 || isClosing(tab.id)) return;
    // Chrome activates on press, not release.
    activateTab(tab.id);

    const bar = barRef.current;
    if (!bar) return;
    const getEl = () => bar.querySelector<HTMLElement>(`.tab[data-tab-id="${CSS.escape(tab.id)}"]`);
    const startEl = getEl();
    if (!startEl) return;
    const grab = e.clientX - startEl.getBoundingClientRect().left;
    const originGroup = tab.groupId ?? null;
    const drag = {
      startX: e.clientX,
      startY: e.clientY,
      x: e.clientX,
      y: e.clientY,
      started: false,
      group: originGroup,
      orderKey: "",
      hover: null as { id: string; since: number } | null,
      timer: 0,
    };
    const membersOf = (groupId: string) => getLiveTabs().filter((t) => t.groupId === groupId && t.id !== tab.id);

    const place = () => {
      const el = getEl();
      if (!el) return;
      const rect = el.getBoundingClientRect();
      const layoutLeft = rect.left - currentShift(el);
      const left = clamp(drag.x - grab, 0, window.innerWidth - rect.width);
      el.style.transform = `translateX(${left - layoutLeft}px)`;
    };

    /** Another group's block the pointer is over (the tab's own group doesn't count while it is in it). */
    const blockUnderPointer = (): HTMLElement | null => {
      const barRect = bar.getBoundingClientRect();
      if (drag.y < barRect.top || drag.y > barRect.bottom) return null;
      let found: HTMLElement | null = null;
      bar.querySelectorAll<HTMLElement>(".tab-group[data-group-id]").forEach((block) => {
        const r = block.getBoundingClientRect();
        if (block.dataset.groupId !== drag.group && drag.x >= r.left && drag.x <= r.right) found = block;
      });
      return found;
    };

    /** Reorders the strip around the dragged tab, and decides whether it is still in its group. */
    const reorderLocally = () => {
      const el = getEl();
      if (!el) return;
      // Over another group the strip holds still (a swap would slide the group out from under the pointer).
      if (blockUnderPointer()) return;
      const rect = el.getBoundingClientRect();
      const center = clamp(drag.x - grab, 0, window.innerWidth - rect.width) + rect.width / 2;
      const entries: { ids: string[]; center: number }[] = [];
      let stays = drag.group;
      for (const child of Array.from(bar.children)) {
        if (!(child instanceof HTMLElement) || child.classList.contains("closing")) continue;
        if (child.classList.contains("tab")) {
          if (child.dataset.tabId && child.dataset.tabId !== tab.id) entries.push({ ids: [child.dataset.tabId], center: centerOf(child) });
        } else if (child.classList.contains("tab-group")) {
          const groupId = child.dataset.groupId ?? "";
          const ids = membersOf(groupId).map((t) => t.id);
          if (groupId === drag.group) {
            // Its own group: tabs reorder inside it, until the tab is pulled out past an end.
            const r = child.getBoundingClientRect();
            const first = child.querySelector<HTMLElement>(".tab-group-chip");
            const left = first ? first.getBoundingClientRect().right : r.left;
            if (center < left || center > r.right) {
              stays = null;
              if (ids.length) entries.push({ ids, center: r.left + r.width / 2 });
            } else {
              child.querySelectorAll<HTMLElement>(".tab[data-tab-id]").forEach((t) => {
                if (t.dataset.tabId && t.dataset.tabId !== tab.id) entries.push({ ids: [t.dataset.tabId], center: centerOf(t) });
              });
            }
          } else if (ids.length) {
            entries.push({ ids, center: centerOf(child) }); // another group: one block
          }
        }
      }
      const to = entries.filter((en) => en.center < center).length;
      const order = [...entries.slice(0, to).flatMap((en) => en.ids), tab.id, ...entries.slice(to).flatMap((en) => en.ids)];
      if (order.length !== getLiveTabs().length) return;
      const key = `${stays ?? ""}|${order.join(",")}`;
      if (key === drag.orderKey) return;
      drag.orderKey = key;
      drag.group = stays;
      showDragView(order, { tabId: tab.id, groupId: stays });
    };

    /** Resting over another group opens its tab list; the pointer then picks the row. */
    const updateHover = () => {
      window.clearTimeout(drag.timer);
      const open = useTabsStore.getState().dropList;
      const barRect = bar.getBoundingClientRect();
      if (open) {
        const block = bar.querySelector<HTMLElement>(`.tab-group[data-group-id="${CSS.escape(open.groupId)}"]`);
        if (!block) {
          useTabsStore.setState({ dropList: null });
          return;
        }
        const r = block.getBoundingClientRect();
        const n = membersOf(open.groupId).length;
        const listLeft = r.left + (parseFloat(block.style.getPropertyValue("--line-left")) || 0);
        const listTop = r.bottom + LIST_GAP;
        const listBottom = listTop + LIST_PAD * 2 + n * LIST_ROW_H;
        const inList = drag.x >= listLeft && drag.x <= listLeft + LIST_W && drag.y >= r.bottom && drag.y <= listBottom;
        const inBlock = drag.x >= r.left && drag.x <= r.right && drag.y >= barRect.top && drag.y <= r.bottom;
        if (!inList && !inBlock) {
          drag.hover = null;
          useTabsStore.setState({ dropList: null });
        } else if (inList) {
          const index = clamp(Math.round((drag.y - listTop - LIST_PAD) / LIST_ROW_H), 0, n);
          if (index !== open.index) useTabsStore.setState({ dropList: { groupId: open.groupId, index } });
        }
        return;
      }
      const groupId = blockUnderPointer()?.dataset.groupId;
      if (!groupId) {
        drag.hover = null;
        return;
      }
      if (drag.hover?.id !== groupId) drag.hover = { id: groupId, since: performance.now() };
      const waited = performance.now() - drag.hover.since;
      if (waited >= DWELL_MS) {
        useTabsStore.setState({ dropList: { groupId, index: membersOf(groupId).length } });
      } else {
        drag.timer = window.setTimeout(updateHover, DWELL_MS - waited + 10);
      }
    };

    const onMove = (ev: MouseEvent) => {
      drag.x = ev.clientX;
      drag.y = ev.clientY;
      if (!drag.started) {
        if (Math.abs(ev.clientX - drag.startX) < 5 && Math.abs(ev.clientY - drag.startY) < 5) return;
        drag.started = true;
        activeDrag = { apply: place };
        useTabsStore.setState({ dragging: { id: tab.id } });
      }
      updateHover();
      // While a group's list is open the strip holds still.
      if (!useTabsStore.getState().dropList) reorderLocally();
      place();
    };

    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      window.clearTimeout(drag.timer);
      activeDrag = null;
      const el = getEl();
      if (el) el.style.transform = "";
      if (!drag.started) return;
      const { dropList: list, dragView } = useTabsStore.getState();
      useTabsStore.setState({ dragging: null, dropList: null });
      if (list) {
        window.api?.tabs.groupAdd(tab.id, list.groupId, list.index);
        flashTab(tab.id, list.groupId);
      } else {
        const order = dragView?.order ?? getLiveTabs().map((t) => t.id);
        window.api?.tabs.reorder(order, tab.id, drag.group);
        if (drag.group !== originGroup) flashTab(tab.id, drag.group ?? originGroup ?? undefined);
      }
      finishDragView();
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }

  // ---- Drag a group by its chip (a click without moving folds / unfolds it) ---------------
  function handleChipMouseDown(e: ReactMouseEvent, group: TabGroup) {
    if (e.button !== 0) return;
    e.preventDefault();
    const bar = barRef.current;
    if (!bar) return;
    const getBlock = () => bar.querySelector<HTMLElement>(`.tab-group[data-group-id="${CSS.escape(group.id)}"]`);
    const startBlock = getBlock();
    if (!startBlock) return;
    const grab = e.clientX - startBlock.getBoundingClientRect().left;
    const drag = { startX: e.clientX, x: e.clientX, started: false, orderKey: "", beforeId: null as string | null };

    const place = () => {
      const block = getBlock();
      if (!block) return;
      const rect = block.getBoundingClientRect();
      const layoutLeft = rect.left - currentShift(block);
      const left = clamp(drag.x - grab, 0, window.innerWidth - rect.width);
      block.style.transform = `translateX(${left - layoutLeft}px)`;
    };

    const onMove = (ev: MouseEvent) => {
      drag.x = ev.clientX;
      if (!drag.started) {
        if (Math.abs(ev.clientX - drag.startX) < 5) return;
        drag.started = true;
        activeDrag = { apply: place };
        useTabsStore.setState({ dragging: { id: `group:${group.id}` } });
      }
      const block = getBlock();
      if (!block) return;
      const rect = block.getBoundingClientRect();
      const center = clamp(drag.x - grab, 0, window.innerWidth - rect.width) + rect.width / 2;
      const live = getLiveTabs();
      const entries: { ids: string[]; center: number }[] = [];
      for (const child of Array.from(bar.children)) {
        if (!(child instanceof HTMLElement) || child === block || child.classList.contains("closing")) continue;
        if (child.classList.contains("tab") && child.dataset.tabId) entries.push({ ids: [child.dataset.tabId], center: centerOf(child) });
        else if (child.classList.contains("tab-group")) {
          const ids = live.filter((t) => t.groupId === child.dataset.groupId).map((t) => t.id);
          if (ids.length) entries.push({ ids, center: centerOf(child) });
        }
      }
      const mine = live.filter((t) => t.groupId === group.id).map((t) => t.id);
      const to = entries.filter((en) => en.center < center).length;
      const order = [...entries.slice(0, to).flatMap((en) => en.ids), ...mine, ...entries.slice(to).flatMap((en) => en.ids)];
      const key = order.join(",");
      if (order.length === live.length && key !== drag.orderKey) {
        drag.orderKey = key;
        drag.beforeId = entries.slice(to)[0]?.ids[0] ?? null;
        showDragView(order, null);
      }
      place();
    };

    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      activeDrag = null;
      const block = getBlock();
      if (block) block.style.transform = "";
      useTabsStore.setState({ dragging: null });
      if (!drag.started) {
        const latest = getGroup(group.id);
        if (latest) toggleGroupCollapsed(latest);
        return;
      }
      window.api?.tabs.groupMove(group.id, drag.beforeId);
      finishDragView();
    };

    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  }

  function renderTab(tab: Tab) {
    const closing = closingIds.has(tab.id);
    const folded = tab.hidden && !closing;
    const title = tabDisplayTitle(tab);
    const isDragging = draggingTab?.id === tab.id;
    const narrow = effectiveTabWidth < 64;
    return (
      <div
        key={tab.id}
        data-tab-id={tab.id}
        aria-hidden={folded || undefined}
        onMouseDown={(e) => handleTabMouseDown(e, tab)}
        onAuxClick={(e) => {
          if (e.button === 1) {
            e.preventDefault();
            closeTab(tab.id, { viaMouse: true });
          }
        }}
        onContextMenu={(e) => openTabContextMenu(e, tab)}
        className={[
          "tab",
          tab.isActive && "active",
          closing && "closing",
          folded && "folded",
          isDragging && "dragging",
          narrow && "narrow",
          enteringIds.has(tab.id) && "entering",
          flashTabs.has(tab.id) && "flash",
        ].filter(Boolean).join(" ")}
        style={{
          width: folded ? 0 : `${effectiveTabWidth}px`,
        }}
        title={isInternalUrl(tab.url) ? title : `${title}\n${formatDisplayUrl(tab.url)}`}
      >
        {tab.isLoading && !isInternalUrl(tab.url) ? (
          <span className="tab-spinner" aria-label="Loading" />
        ) : isInternalUrl(tab.url) ? (
          <img src={logo} alt="" className="tab-favicon" />
        ) : (
          <TabFavicon key={tab.faviconUrl ?? "none"} src={tab.faviconUrl} />
        )}
        <span className="tab-title">{title}</span>
        {(tab.audible || tab.muted) && !narrow && (
          <button
            type="button"
            className={`tab-audio${tab.muted ? " muted" : ""}`}
            title={tab.muted ? "Unmute tab" : "Mute tab"}
            onMouseDown={(e) => e.stopPropagation()}
            onClick={(e) => {
              e.stopPropagation();
              toggleTabMuted(tab.id);
            }}
          >
            <span className="material-symbols-outlined">{tab.muted ? "volume_off" : "volume_up"}</span>
          </button>
        )}
        <button
          type="button"
          className="tab-close"
          title="Close tab (Ctrl+W)"
          aria-label="Close tab"
          onMouseDown={(e) => e.stopPropagation()}
          onClick={(e) => {
            e.stopPropagation();
            closeTab(tab.id, { viaMouse: true });
          }}
        >
          <svg width="10" height="10" viewBox="0 0 10 10" fill="currentColor">
            <path d="M9,1L1,9M1,1l8,8" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" />
          </svg>
        </button>
      </div>
    );
  }

  return (
    <div
      ref={barRef}
      className={`tab-bar${draggingTab ? " dragging-tabs" : ""}`}
      onMouseLeave={() => useTabsStore.setState({ frozenTabWidth: null })}
    >
      {items.map((item) => {
        if (item.kind === "tab") return renderTab(item.tab);
        const { group } = item;
        const isDragging = draggingTab?.id === `group:${group.id}`;
        const open = dropList?.groupId === group.id;
        const chip = chipWidth(group);
        return (
          <div
            key={`${group.id}:${item.tabs[0].id}`}
            className={["tab-group", group.sessionId && "agent", group.collapsed && "collapsed", isDragging && "dragging", open && "drop-open"].filter(Boolean).join(" ")}
            data-group-id={group.id}
            style={{ ["--gc" as string]: groupColorHex(group.color), ["--line-left" as string]: `${chip + TAB_GAP}px` }}
          >
            <GroupChip group={group} count={item.tabs.length} width={chip} bump={flashGroups.has(group.id)} onMouseDown={(e) => handleChipMouseDown(e, group)} />
            {item.tabs.map(renderTab)}
            {foldedCount(group, item.tabs) > 0 && <FoldedStack count={foldedCount(group, item.tabs)} />}
            {open && <DropList members={item.tabs} index={dropList.index} color={groupColorHex(group.color)} left={chip + TAB_GAP} />}
          </div>
        );
      })}
      <button
        onClick={() => addTab(NEW_TAB_URL)}
        className="new-tab-button"
        title="New tab (Ctrl+T)"
        aria-label="New tab"
      >
        <svg width="14" height="14" viewBox="0 0 14 14" fill="none">
          <path d="M7 1.5v11M1.5 7h11" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
        </svg>
      </button>

      {/* Window Controls - Windows (right side) */}
      {PLATFORM === "win32" && <WindowControls />}
    </div>
  );
}

/** The vertical list of a group's tabs a dragged tab can be dropped into (drawn over the page: an overlay). */
function DropList({ members, index, color, left }: { members: Tab[]; index: number; color: string; left: number }) {
  return (
    <OverlayPortal slot="tab-drop-list" margin={20} forwardMouse>
      <div className="tab-drop-list" style={{ width: LIST_W, left, ["--gc" as string]: color }}>
        {members.map((t) => (
          <div key={t.id} className="tab-drop-row">
            {isInternalUrl(t.url) ? <img src={logo} alt="" className="tab-favicon" /> : <TabFavicon key={t.faviconUrl ?? "none"} src={t.faviconUrl} />}
            <span className="tab-drop-title">{tabDisplayTitle(t)}</span>
          </div>
        ))}
        <div className="tab-drop-line" style={{ top: LIST_PAD + index * LIST_ROW_H }} />
      </div>
    </OverlayPortal>
  );
}

/** Cards peeking out behind an agent group's visible tab: more tabs are folded away. */
function FoldedStack({ count }: { count: number }) {
  return (
    <div className="tab-group-stack" title={`${count} more ${count === 1 ? "tab" : "tabs"} in this group · click the group to show`} style={{ width: STACK_W }}>
      <span style={{ ["--i" as string]: 0 }} />
      {count > 1 && <span style={{ ["--i" as string]: 1 }} />}
      {count > 2 && <span style={{ ["--i" as string]: 2 }} />}
    </div>
  );
}

/** A group's colored label: click folds, drag moves, double-click / right-click rename and more. */
function GroupChip({ group, count, width, bump, onMouseDown }: { group: TabGroup; count: number; width: number; bump: boolean; onMouseDown: (e: ReactMouseEvent) => void }) {
  const renaming = useTabsStore((s) => s.renamingGroupId === group.id);
  const running = useSessionsStore((s) => !!group.sessionId && !!s.runningAgents[group.sessionId]);
  const [draft, setDraft] = useState(group.name);
  const inputRef = useRef<HTMLInputElement>(null);
  const finished = useRef(false);

  useEffect(() => {
    if (!renaming) return;
    finished.current = false;
    setDraft(group.name);
    window.requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [renaming]);

  function finish(commit: boolean) {
    if (finished.current) return;
    finished.current = true;
    useTabsStore.setState({ renamingGroupId: null });
    if (commit && draft.trim() !== group.name) window.api?.tabs.groupUpdate(group.id, { name: draft.trim() });
  }

  if (renaming) {
    return (
      <div className="tab-group-chip editing" data-group-id={group.id}>
        <input
          ref={inputRef}
          className="tab-group-input"
          value={draft}
          maxLength={40}
          placeholder="Name this group"
          style={{ width: Math.max(96, Math.min(180, textWidth(draft || "Name this group") + 14)) }}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={(e) => {
            e.stopPropagation();
            if (e.key === "Enter") finish(true);
            else if (e.key === "Escape") finish(false);
          }}
          onBlur={() => finish(true)}
          onMouseDown={(e) => e.stopPropagation()}
        />
      </div>
    );
  }

  return (
    <button
      type="button"
      className={`tab-group-chip${group.sessionId ? " agent" : ""}${running ? " running" : ""}${bump ? " bump" : ""}`}
      data-group-id={group.id}
      style={{ width }}
      title={`${group.name || "Unnamed group"} · ${count} ${count === 1 ? "tab" : "tabs"}${group.collapsed ? " (click to expand)" : " (click to collapse)"}${group.sessionId ? " · agent task" : ""}`}
      aria-expanded={!group.collapsed}
      onMouseDown={onMouseDown}
      onDoubleClick={() => renameGroup(group.id)}
      onContextMenu={(e) => openGroupContextMenu(e, group)}
    >
      {group.sessionId && <span className="material-symbols-outlined tab-group-icon">smart_toy</span>}
      {group.name && <span className="tab-group-name">{group.name}</span>}
      {group.collapsed && (group.sessionId
        ? <span className="tab-group-count more">{count}<span className="material-symbols-outlined">unfold_more</span></span>
        : <span className="tab-group-count">{count}</span>)}
    </button>
  );
}
