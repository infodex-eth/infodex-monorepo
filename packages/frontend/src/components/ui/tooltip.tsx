import { useState } from "preact/hooks";

import { InfoIcon } from "@/components/svg-icons";

// First tooltip primitive (M25.2 D4). Wraps DaisyUI `tooltip`/`data-tip` with a
// small info-icon trigger so a field label can carry a one-line explainer
// without crowding the form copy.
//
// The trigger is a focusable <button type="button"> (never submits its form),
// and tapping it toggles `tooltip-open`: DaisyUI tooltips are hover-only CSS, so
// the toggle is what makes them usable on touch (the app is tested on iPhone).
// `data-tip` is a plain string attribute, so `tip` is text — not rich content;
// where a sentence isn't enough, link to a /notes/:slug page beside the field
// instead.

export type TooltipPosition = "top" | "bottom" | "left" | "right";

export interface TooltipProps {
  /** The explainer text shown in the bubble. */
  tip: string;
  /** Which side the bubble opens on. Defaults to `top`. */
  position?: TooltipPosition;
  /** Accessible label for the icon-only trigger. Defaults to "More info". */
  label?: string;
}

export function Tooltip({ tip, position = "top", label = "More info" }: TooltipProps) {
  const [open, setOpen] = useState(false);
  return (
    <span
      class={`tooltip tooltip-${position} ${open ? "tooltip-open" : ""} align-middle`}
      data-tip={tip}
    >
      <button
        type="button"
        aria-label={label}
        class="align-middle text-base-content/60 hover:text-base-content cursor-help"
        // `preventDefault` + `stopPropagation` so a trigger placed inside a
        // <label> (publish fields, coverage toggle) toggles the tip WITHOUT
        // activating the label's control (focusing the input / opening a select).
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        onBlur={() => setOpen(false)}
      >
        <InfoIcon className="h-[1.125em] w-[1.125em]" />
      </button>
    </span>
  );
}
