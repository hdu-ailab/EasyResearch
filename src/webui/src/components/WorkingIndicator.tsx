import "./working-indicator.css";

/** View-only feedback: the caller owns when work starts and settles. */
export function WorkingIndicator({ label }: { label: string }) {
  return (
    <span className="er-working-label" role="status" aria-label={label}>
      {label}
      <span aria-hidden="true" data-label={label} />
    </span>
  );
}
