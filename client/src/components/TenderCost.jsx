const KINDS = {
  extract: "Clause extraction", verify: "Verification", overview: "Overview",
  "previous-analysis": "Earlier analyses", ocr: "Scanned pages", chat: "Chat",
  "chat-fulldoc": "Chat with source documents", "exec-summary": "Executive summary",
  "summary-keys": "Summary questions", "note-exec-point": "Notes added to summary",
  interpret: "Clause interpretation", "interpret-jev": "Interpretation scoring",
};

export function CostAmount({ cost }) {
  if (cost?.usd == null) return <span className="muted">{cost?.unpricedCalls ? "Unavailable" : "—"}</span>;
  const dollars = cost.usd > 0 && cost.usd < 0.01 ? "<$0.01" : `$${cost.usd.toFixed(2)}`;
  return <span className="cost-amount" title={cost.complete ? "Model charges in USD; estimates may differ from your provider invoice." : `${cost.unpricedCalls} recorded call(s) could not be priced. This is a partial amount.`}>
    {cost.estimated ? "≈ " : ""}{dollars}{!cost.complete && " (partial)"}
  </span>;
}

export default function TenderCost({ cost }) {
  if (!cost) return null;
  return (
    <details className="tender-cost small">
      <summary>Total API cost: <strong><CostAmount cost={cost} /></strong> <span className="muted">USD</span></summary>
      <p className="muted">Includes recorded analysis, OCR, chat and summary usage. Estimates may differ from your provider invoice; unrecorded requests and fees are excluded.</p>
      <table className="table">
        <thead><tr><th>Activity</th><th>Calls recorded</th><th>Cost (USD)</th></tr></thead>
        <tbody>{Object.entries(cost.byKind || {}).map(([kind, subtotal]) => (
          <tr key={kind}><td>{KINDS[kind] || kind}</td><td>{subtotal.pricedCalls + subtotal.unpricedCalls}</td><td><CostAmount cost={subtotal} /></td></tr>
        ))}</tbody>
      </table>
      {cost.unpricedCalls > 0 && <p className="muted">Cost is unavailable for {cost.unpricedCalls} recorded call(s) because pricing or usage data is missing.</p>}
    </details>
  );
}
