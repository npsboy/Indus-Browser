/** The small expand / collapse chevron used across the sidebar. */
export default function Chevron({ expanded }: { expanded: boolean }) {
  return (
    <span className={`agent-group-chevron${expanded ? ' agent-group-chevron-expanded' : ''}`}>
      <svg width="10" height="6" viewBox="0 0 10 6" fill="none">
        <path d="M1 1L5 5L9 1" stroke="currentColor" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    </span>
  );
}
