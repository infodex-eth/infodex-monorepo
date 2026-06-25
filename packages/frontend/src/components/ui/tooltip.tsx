import { useLayoutEffect, useRef, useState } from "preact/hooks";
import { createPortal } from "preact/compat";

import { InfoIcon } from "@/components/svg-icons";

// First tooltip primitive (M25.2 D4; viewport-bounded M25.2-fix). A focusable
// info-icon trigger that carries a one-line explainer beside a field label.
//
// The bubble is JS-positioned and rendered in a `document.body` portal as a
// `position: fixed` element, then CLAMPED to the viewport — DaisyUI's pure-CSS
// `data-tip` bubble is centered on the trigger with no collision handling, so on
// a narrow (phone) screen it overflowed the window edge and was invisible. The
// clamp mirrors the proven `link-preview-wrapper.tsx` math (measure the trigger +
// bubble, center horizontally, then pin both edges inside the viewport; flip
// above/below by available room). The portal keeps `position: fixed` honest even
// under a transformed ancestor (cards/modals).
//
// Touch + desktop: a tap toggles it open (DaisyUI tooltips are hover-only CSS, no
// use on touch — the app is tested on iPhone); a real mouse pointer opens it on
// hover. `tip` is a plain string — for richer help, link a /notes/:slug page.

export type TooltipPosition = "top" | "bottom" | "left" | "right";

export interface TooltipProps {
  /** The explainer text shown in the bubble. */
  tip: string;
  /** Preferred side. `top`/`left`/`right` open above; `bottom` opens below. The
   *  bubble still flips to the opposite side when the preferred one lacks room. */
  position?: TooltipPosition;
  /** Accessible label for the icon-only trigger. Defaults to "More info". */
  label?: string;
}

interface Coords {
  left: number;
  top: number;
}

const PAD = 8; // min gap kept between the bubble and each viewport edge
const GAP = 6; // gap between the trigger and the bubble

export function Tooltip({ tip, position = "top", label = "More info" }: TooltipProps) {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const bubbleRef = useRef<HTMLSpanElement>(null);
  const [open, setOpen] = useState(false);
  const [coords, setCoords] = useState<Coords | null>(null);

  // Measure trigger + bubble and position the bubble fully inside the viewport.
  // `useLayoutEffect` runs before paint, so the initial (coords-less, hidden)
  // render is never shown. Close on scroll/resize — a fixed bubble would
  // otherwise drift away from its now-moved trigger.
  useLayoutEffect(() => {
    if (!open) return;
    const trigger = triggerRef.current;
    const bubble = bubbleRef.current;
    if (!trigger || !bubble) return;

    const t = trigger.getBoundingClientRect();
    const b = bubble.getBoundingClientRect();
    const vw = window.innerWidth;
    const vh = window.innerHeight;

    // Horizontal: center on the trigger using the bubble's real width, then clamp
    // so neither edge leaves the viewport.
    let left = t.left + t.width / 2 - b.width / 2;
    left = Math.max(PAD, Math.min(left, vw - b.width - PAD));

    // Vertical: honor the preference, flipping when the preferred side lacks room.
    const fitsAbove = t.top - b.height - GAP >= PAD;
    const fitsBelow = t.bottom + b.height + GAP <= vh - PAD;
    const below = position === "bottom" ? fitsBelow || !fitsAbove : !fitsAbove && fitsBelow;
    const top = below ? t.bottom + GAP : Math.max(PAD, t.top - b.height - GAP);

    setCoords({ left, top });

    const close = () => setOpen(false);
    window.addEventListener("scroll", close, true);
    window.addEventListener("resize", close);
    return () => {
      window.removeEventListener("scroll", close, true);
      window.removeEventListener("resize", close);
    };
  }, [open, tip, position]);

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        aria-label={label}
        class="align-middle text-base-content/60 hover:text-base-content cursor-help"
        // `preventDefault` + `stopPropagation` so a trigger inside a <label>
        // (publish fields, coverage toggle) toggles the tip WITHOUT activating the
        // label's control. onClick covers touch tap + keyboard Enter/Space; hover
        // is gated to a real mouse pointer so a touch tap doesn't open-then-close.
        onClick={(e) => {
          e.preventDefault();
          e.stopPropagation();
          setOpen((v) => !v);
        }}
        onPointerEnter={(e) => {
          if (e.pointerType === "mouse") setOpen(true);
        }}
        onPointerLeave={(e) => {
          if (e.pointerType === "mouse") setOpen(false);
        }}
        onBlur={() => setOpen(false)}
      >
        <InfoIcon className="h-[1.125em] w-[1.125em]" />
      </button>
      {open &&
        createPortal(
          <span
            ref={bubbleRef}
            role="tooltip"
            class="fixed w-max max-w-[calc(100vw-1rem)] rounded bg-neutral px-2 py-1 text-sm leading-snug text-neutral-content shadow-lg pointer-events-none"
            style={{
              left: coords ? coords.left : 0,
              top: coords ? coords.top : 0,
              visibility: coords ? "visible" : "hidden",
              // Above DaisyUI's `.modal` (z-index: 999) — tooltips render inside the
              // dispute/appeal modals and the bubble is body-portaled. Set inline (not
              // a `z-[…]` class) to satisfy the design guard's no-arbitrary-sizing rule.
              zIndex: 1100,
            }}
          >
            {tip}
          </span>,
          document.body,
        )}
    </>
  );
}
