import Chevron from "./Chevron";
import { toggled, useSessionsStore } from "../../stores/sessionsStore";

type PanelsProps = {
  isTipsOpen: boolean;
  onToggleTips: () => void;
  isChecklistOpen: boolean;
  onToggleChecklist: () => void;
  isNotepadOpen: boolean;
  onToggleNotepad: () => void;
};

/** The agent's received tips, checklist and notepad, above the conversation. */
export default function AgentPanels({ isTipsOpen, onToggleTips, isChecklistOpen, onToggleChecklist, isNotepadOpen, onToggleNotepad }: PanelsProps) {
  const receivedTips = useSessionsStore((s) => s.receivedTips);
  const expandedTips = useSessionsStore((s) => s.expandedTips);
  const checklist = useSessionsStore((s) => s.checklist);
  const agentNotes = useSessionsStore((s) => s.agentNotes);
  const expandedNotes = useSessionsStore((s) => s.expandedNotes);
  const notepadFlash = useSessionsStore((s) => s.notepadFlash);

  const notes = agentNotes.trim()
    ? agentNotes
      .split('\n')
      .map(line => line.replace(/^\s*[-*•]\s*/, '').trim())
      .filter(Boolean)
    : null;

  return (
    <>
      {receivedTips.length > 0 && (
        <div className="agent-notepad">
          <button
            type="button"
            className="agent-notepad-toggle"
            onClick={onToggleTips}
            aria-expanded={isTipsOpen}
          >
            <span className="material-symbols-outlined agent-notepad-icon">lightbulb</span>
            <span className="agent-notepad-title">Received tips</span>
            <span className="agent-notepad-count">{receivedTips.length}</span>
            <Chevron expanded={isTipsOpen} />
          </button>
          {isTipsOpen && (
            <div className="agent-notepad-list">
              {receivedTips.map(tip => {
                const isOpen = expandedTips.has(tip.id);
                return (
                  <button
                    key={tip.id}
                    type="button"
                    className={`agent-note${isOpen ? ' agent-note-open' : ''}`}
                    onClick={() => useSessionsStore.setState(s => ({ expandedTips: toggled(s.expandedTips, tip.id) }))}
                    aria-expanded={isOpen}
                  >
                    <span className="agent-note-text">
                      <span className="agent-tip-source">{tip.auto ? 'Auto-sent' : 'Requested'}</span>
                      {isOpen ? tip.text : tip.description}
                    </span>
                    <Chevron expanded={isOpen} />
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
      {checklist.length > 0 && (
        <div className="agent-notepad agent-checklist">
          <button
            type="button"
            className="agent-notepad-toggle"
            onClick={onToggleChecklist}
            aria-expanded={isChecklistOpen}
          >
            <span className="material-symbols-outlined agent-notepad-icon">checklist</span>
            <span className="agent-notepad-title">Checklist</span>
            <span className="agent-notepad-count">{checklist.filter(item => item.done).length}/{checklist.length}</span>
            <span className="agent-notepad-preview">
              {!isChecklistOpen ? (checklist.find(item => !item.done)?.text ?? 'All done') : ''}
            </span>
            <Chevron expanded={isChecklistOpen} />
          </button>
          {isChecklistOpen && (
            <ul className="agent-checklist-list">
              {checklist.map((item, i) => (
                <li key={i} className={`agent-checklist-item${item.done ? ' agent-checklist-item-done' : ''}`}>
                  <span className="material-symbols-outlined">{item.done ? 'check_box' : 'check_box_outline_blank'}</span>
                  <span>{item.text}</span>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      {notes && (
        <div className={`agent-notepad${notepadFlash ? ' agent-notepad-flash' : ''}`}>
          <button
            type="button"
            className="agent-notepad-toggle"
            onClick={onToggleNotepad}
            aria-expanded={isNotepadOpen}
          >
            <span className="material-symbols-outlined agent-notepad-icon">sticky_note_2</span>
            <span className="agent-notepad-title">Notepad</span>
            <span className="agent-notepad-count">{notes.length}</span>
            <span className="agent-notepad-preview">
              {!isNotepadOpen ? notes[notes.length - 1] : ''}
            </span>
            <Chevron expanded={isNotepadOpen} />
          </button>
          {isNotepadOpen && (
            <div className="agent-notepad-list">
              {notes.map((note, i) => {
                const isOpen = expandedNotes.has(i);
                return (
                  <button
                    key={i}
                    type="button"
                    className={`agent-note${isOpen ? ' agent-note-open' : ''}`}
                    onClick={() => useSessionsStore.setState(s => ({ expandedNotes: toggled(s.expandedNotes, i) }))}
                    aria-expanded={isOpen}
                  >
                    <span className="agent-note-text">{note}</span>
                    <Chevron expanded={isOpen} />
                  </button>
                );
              })}
            </div>
          )}
        </div>
      )}
    </>
  );
}
