import { create } from "zustand";
import { setSearchEngine } from "../lib/url";

// User settings are owned by main (src/privacy.ts); this is the window's copy.

type SettingsStore = {
  settings: BrowserSettings | null;
  /** INDUS_APPROVAL_MODE, when set, overrides the Approval mode setting for this launch. */
  approvalOverride: ApprovalMode | null;
};

export const useSettingsStore = create<SettingsStore>(() => ({ settings: null, approvalOverride: null }));

const apply = (next: BrowserSettings) => {
  setSearchEngine(next.searchEngine);
  useSettingsStore.setState({ settings: next });
};
window.api?.getSettings().then(apply).catch(() => {});
const offSettings = window.api?.onSettingsChanged(apply);
window.api?.getApprovalModeOverride().then((approvalOverride) => useSettingsStore.setState({ approvalOverride })).catch(() => {});
import.meta.hot?.dispose(() => offSettings?.());
