import type { ComponentChildren } from "preact";

// Centered placeholder for empty lists / no-results panels (M23.4). Created as
// the shared primitive only; existing ad-hoc empty blocks migrate later.

export interface EmptyStateProps {
  /** Headline line. */
  title: ComponentChildren;
  /** Optional secondary explainer line. */
  hint?: ComponentChildren;
  /** Optional CTA / action row rendered under the text. */
  children?: ComponentChildren;
  /** Extra utility classes appended to the wrapper. */
  class?: string;
}

export function EmptyState({ title, hint, children, class: className }: EmptyStateProps) {
  const base = "flex flex-col items-center gap-2 text-center text-base-content/70 py-8";
  return (
    <div class={className ? `${base} ${className}` : base}>
      <div class="font-medium">{title}</div>
      {hint && <div class="text-sm">{hint}</div>}
      {children}
    </div>
  );
}
