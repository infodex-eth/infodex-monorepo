import type { JSX } from "preact";

// daisyUI button that shows an inline spinner and disables itself while `busy`
// (M23.4). The shared busy-state primitive that design-rules.md §Buttons
// mandates over a hand-rolled `<button>` + `loading loading-spinner` +
// `disabled` (the ~35-site sweep onto it landed in M23.12).

export type BusyButtonProps = Omit<
  JSX.HTMLAttributes<HTMLButtonElement>,
  "class" | "disabled"
> & {
  /** When true, show the spinner and disable the button. */
  busy?: boolean;
  /** Disable independently of `busy`. */
  disabled?: boolean;
  /** Extra utility classes appended after the base `btn`. */
  class?: string;
  /** daisyUI spinner size utility. Defaults to `loading-xs`. */
  spinnerClass?: string;
  /** Button `type`. Defaults to `"button"`; pass `"submit"` inside a `<form>`. */
  type?: "button" | "submit" | "reset";
};

export function BusyButton({
  busy = false,
  disabled = false,
  class: className,
  spinnerClass = "loading-xs",
  type = "button",
  children,
  ...rest
}: BusyButtonProps) {
  return (
    <button
      type={type}
      class={className ? `btn ${className}` : "btn"}
      disabled={busy || disabled}
      {...rest}
    >
      {busy && <span class={`loading loading-spinner ${spinnerClass}`} aria-hidden="true" />}
      {children}
    </button>
  );
}
