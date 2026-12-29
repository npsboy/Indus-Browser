import { OverlayPortal } from "../lib/overlay";
import { closeFindBar, focusTabContent, performFind, registerFindInput } from "../lib/tabActions";
import { useChromeStore } from "../stores/chromeStore";
import { getActiveTab } from "../stores/tabsStore";

/** Find in page (Ctrl+F), over the top right of the page. */
export default function FindBar() {
  const showFindBar = useChromeStore((s) => s.showFindBar);
  const findQuery = useChromeStore((s) => s.findQuery);
  const findMatches = useChromeStore((s) => s.findMatches);
  if (!showFindBar) return null;

  return (
    <OverlayPortal slot="find" margin={{ top: 16, right: 26, bottom: 34, left: 26 }} focusable>
    <div className="find-bar">
      <input
        ref={registerFindInput}
        className="find-bar-input"
        value={findQuery}
        onChange={(e) => {
          useChromeStore.setState({ findQuery: e.target.value });
          performFind(e.target.value, true, false);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            performFind(findQuery, !e.shiftKey, true);
          }
          if (e.key === 'Escape') {
            e.preventDefault();
            closeFindBar();
            const activeTab = getActiveTab();
            if (activeTab) focusTabContent(activeTab.id);
          }
        }}
        placeholder="Find in page"
      />
      <span className={`find-bar-count${findMatches && findQuery && findMatches.matches === 0 ? " no-match" : ""}`}>
        {findMatches && findQuery ? `${findMatches.matches > 0 ? findMatches.activeMatch : 0}/${findMatches.matches}` : ""}
      </span>
      <span className="find-bar-divider" />
      <button type="button" className="find-bar-nav" onClick={() => performFind(findQuery, false, true)} aria-label="Previous match" title="Previous (Shift+Enter)" disabled={!findMatches?.matches}>
        <span className="material-symbols-outlined">keyboard_arrow_up</span>
      </button>
      <button type="button" className="find-bar-nav" onClick={() => performFind(findQuery, true, true)} aria-label="Next match" title="Next (Enter)" disabled={!findMatches?.matches}>
        <span className="material-symbols-outlined">keyboard_arrow_down</span>
      </button>
      <button type="button" className="find-bar-close" onClick={closeFindBar} aria-label="Close find bar" title="Close (Esc)">
        <span className="material-symbols-outlined">close</span>
      </button>
    </div>
    </OverlayPortal>
  );
}
