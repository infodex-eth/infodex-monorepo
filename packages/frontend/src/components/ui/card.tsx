import type { JSX } from "preact";

// Shared bordered-panel shell (M23.4). The `border border-base-content/25
// rounded-box` string was hand-duplicated across the listing/buy/purchased/detail
// surfaces; route them all through this so the shell lives in one place. Renders
// a `div` by default; pass `tag="section"` for the semantic sections. All other
// HTML attributes (`title`, `data-testid`, handlers, …) pass through unchanged,
// so migrated sites render byte-identically.

const SHELL = "border border-base-content/25 rounded-box";

export type CardProps = Omit<JSX.HTMLAttributes<HTMLDivElement>, "class"> & {
  /** Intrinsic element to render. Defaults to `div`. */
  tag?: "div" | "section";
  /** Extra utility classes appended after the shared shell. */
  class?: string;
};

export function Card({ tag = "div", class: className, children, ...rest }: CardProps) {
  // `div`/`section` share the same attribute surface; the cast keeps the JSX
  // element type concrete so `rest` typechecks against it.
  const Tag = tag as "div";
  return (
    <Tag class={className ? `${SHELL} ${className}` : SHELL} {...rest}>
      {children}
    </Tag>
  );
}
