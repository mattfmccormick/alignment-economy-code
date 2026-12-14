/** On a payment that no block carries yet: accepted by the node, nothing has moved. */
export function PendingLabel() {
  return (
    <span className="ml-2 text-[10px] uppercase tracking-wide text-gold border border-gold/40 rounded px-1.5 py-0.5">
      Pending
    </span>
  );
}
