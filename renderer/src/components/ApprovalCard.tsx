// Cards that ask the user before the agent (or the chat's read_page tool) goes on
// (PLAN.md 1.2, 1.5): Allow / Deny for an action, and "Done, continue" for a takeover.

function hostOf(url?: string) {
  if (!url) return "";
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

/** Allow / Deny card for an action the gate stopped, or a page the chat wants to read. */
export function ApprovalCard({
  request,
  title = "Approval needed",
  onDecide,
}: {
  request: ActionApprovalRequest;
  title?: string;
  onDecide: (decision: ApprovalDecision) => void;
}) {
  return (
    <div className="approval-card" role="alertdialog" aria-label={title}>
      <div className="approval-card-label">
        <span className="material-symbols-outlined">front_hand</span>
        {title}
      </div>
      <div className="approval-card-summary">{request.summary}</div>
      {request.agentReason && <div className="approval-card-agent-says">Agent says: {request.agentReason}</div>}
      {request.reasons.length > 0 && (
        <ul className="approval-card-reasons">
          {request.reasons.map((reason, i) => (
            <li key={i}>{reason}</li>
          ))}
        </ul>
      )}
      {request.url && (
        <div className="approval-card-url" title={request.url}>
          <span className="material-symbols-outlined">language</span>
          {hostOf(request.url)}
        </div>
      )}
      <div className="approval-card-actions">
        <button type="button" className="approval-card-button approval-card-deny" onClick={() => onDecide("deny")}>
          Deny
        </button>
        <button type="button" className="approval-card-button approval-card-allow" onClick={() => onDecide("allow")}>
          Allow
        </button>
      </div>
    </div>
  );
}

/** The agent hands control to the user (a login, a payment, or it is stuck) and waits for "Done, continue". */
export function TakeoverCard({
  request,
  onDone,
  onShowTab,
}: {
  request: TakeoverRequest;
  onDone: () => void;
  onShowTab?: () => void;
}) {
  const stuck = request.source === "stuck";
  return (
    <div className="approval-card approval-card-takeover" role="alertdialog" aria-label="Your turn">
      <div className="approval-card-label">
        <span className="material-symbols-outlined">{stuck ? "help" : "pan_tool_alt"}</span>
        {stuck ? "The agent is stuck and needs your help" : "Your turn"}
      </div>
      <div className="approval-card-summary">{request.reason}</div>
      <div className="approval-card-note">
        {stuck
          ? "Do the step it is stuck on in its tab, then click Done and it will carry on from there."
          : "The agent is paused and is not looking at the page. Do this step yourself in its tab, then click Done."}
      </div>
      {request.url && (
        <div className="approval-card-url" title={request.url}>
          <span className="material-symbols-outlined">language</span>
          {hostOf(request.url)}
        </div>
      )}
      <div className="approval-card-actions">
        {onShowTab && (
          <button type="button" className="approval-card-button approval-card-deny" onClick={onShowTab}>
            Show tab
          </button>
        )}
        <button type="button" className="approval-card-button approval-card-allow" onClick={onDone}>
          Done, continue
        </button>
      </div>
    </div>
  );
}
