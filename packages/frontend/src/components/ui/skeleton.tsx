import type { HTMLAttributes } from "preact";

// Pure presentational placeholder (DaisyUI `skeleton`): a pulsing, theme-aware
// box that respects `prefers-reduced-motion`. DaisyUI sets NO intrinsic size,
// so every call site MUST supply height + width via `class`. Decorative by
// default — `aria-hidden` so screen readers don't announce empty boxes; the
// surrounding region carries the loading semantics (see `UserPageSkeleton`,
// which is the live `role="status"`).
//
// Renders a `div` for block contexts (card/page bars). Pass `tag="span"` for a
// placeholder sitting inside inline flow (e.g. a `<small>`), where a block
// `<div>` would be invalid HTML — and include `inline-block` in `class`, or the
// inline `<span>` collapses to zero height (inline boxes ignore `height`).

export type SkeletonProps = Omit<HTMLAttributes<HTMLDivElement>, "class"> & {
  /** Intrinsic element to render. Defaults to `div`; use `span` inline. */
  tag?: "div" | "span";
  /** Height/width utilities — required for any visible box. */
  class?: string;
};

export function Skeleton({ tag = "div", class: className, ...rest }: SkeletonProps) {
  // `div`/`span` share the same attribute surface; the cast keeps the JSX
  // element type concrete so `rest` typechecks (mirrors `Card`).
  const Tag = tag as "div";
  return <Tag class={`skeleton ${className ?? ""}`} aria-hidden="true" {...rest} />;
}
