import type { JSX } from "preact";

// daisyUI button that shows an inline spinner and disables itself while `busy`
// (M23.4). Created as the shared primitive only — the broad migration of the
// ~35 ad-hoc `btn` + `loading loading-spinner` sites is deferred to M23.12.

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
};

export function BusyButton({
  busy = false,
  disabled = false,
  class: className,
  spinnerClass = "loading-xs",
  children,
  ...rest
}: BusyButtonProps) {
  return (
    <button
      type="button"
      class={className ? `btn ${className}` : "btn"}
      disabled={busy || disabled}
      {...rest}
    >
      {busy && <span class={`loading loading-spinner ${spinnerClass}`} aria-hidden="true" />}
      {children}
    </button>
  );
}
