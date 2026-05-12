import { useEffect, useState, useRef } from "preact/hooks";
import { useLocation } from "wouter-preact";
import DOMPurify from "dompurify";
import { getPreviewContent } from "../lib/markdown";
import type { ComponentChildren } from "preact";

interface PopupState {
  href: string;
  blockId: string | null;
  content: string;
  left: number;
  top: number | string;
  bottom: number | string;
  maxHeight: number;
}

interface Props {
  children: ComponentChildren;
}

function escapeHtml(unsafe: string) {
  return unsafe
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

export default function LinkPreviewWrapper({ children }: Props) {
  const [, setLocation] = useLocation();
  const [popups, setPopups] = useState<PopupState[]>([]);

  const openTimer = useRef<NodeJS.Timeout | null>(null);
  const closeAllTimer = useRef<NodeJS.Timeout | null>(null);
  const sliceTimer = useRef<NodeJS.Timeout | null>(null);

  const clearTimers = () => {
    if (openTimer.current) clearTimeout(openTimer.current);
    if (closeAllTimer.current) clearTimeout(closeAllTimer.current);
    if (sliceTimer.current) clearTimeout(sliceTimer.current);
  };

  useEffect(() => {
    return () => clearTimers();
  }, []);

  const handleMouseOver = (e: MouseEvent) => {
    const target = e.target as HTMLElement;
    const levelContainer = target.closest("[data-level]");
    const currentLevel = levelContainer
      ? parseInt(levelContainer.getAttribute("data-level") || "-1", 10)
      : -1;

    if (closeAllTimer.current) clearTimeout(closeAllTimer.current);

    // Targeting ANY link with an href
    const link = target.closest("a[href]") as HTMLAnchorElement | null;

    if (!link) {
      if (sliceTimer.current) clearTimeout(sliceTimer.current);
      sliceTimer.current = setTimeout(() => {
        setPopups((prev) => prev.slice(0, currentLevel + 1));
      }, 300);
      if (openTimer.current) clearTimeout(openTimer.current);
      return;
    }

    clearTimers();
    const href = link.getAttribute("href")!;
    const rawBlockId = link.getAttribute("data-block");
    // Auto-prefix the secure "block-" tag if the developer wrote standard HTML without it
    const blockId = rawBlockId
      ? rawBlockId.startsWith("block-")
        ? rawBlockId
        : `block-${rawBlockId}`
      : null;

    // Evaluate if the link goes outside your website
    const isExternal = link.origin !== window.location.origin;

    openTimer.current = setTimeout(async () => {
      let content = "";

      if (isExternal) {
        // Warning layout for external links
        content = `
          <div>
            <h5 class="text-warning pb-3">
              External link. Be cautious.
            </h5>
            <p class="pb-0">This link points to an external website:</p>
            <p class="break-all">${escapeHtml(href)}</p>
          </div>
        `;
        content = DOMPurify.sanitize(content, {
          ADD_ATTR: ["data-internal", "data-block", "id"],
          FORBID_ATTR: ["style"],
        });
      } else {
        // Safe internal Markdown lookup
        const pageSlug = href.split("/").pop()?.split("#")[0] || "";
        content = await getPreviewContent(pageSlug, blockId);
      }

      // Check dimensions AFTER the network/indexedDb delay for maximum accuracy
      const rect = link.getBoundingClientRect();

      // We assume max widths based on our Tailwind classes (md:w-96 = 384px, w-80 = 320px)
      const popupMaxWidth = window.innerWidth >= 768 ? 384 : 320;
      const popupMaxHeight = 384;
      const padding = 16;

      let left = rect.left;

      // Ensure the popup doesn't overflow the RIGHT or LEFT edges
      if (left + popupMaxWidth > window.innerWidth - padding) {
        left = Math.max(padding, window.innerWidth - popupMaxWidth - padding);
      }

      // Calculate vertical space available to decide orientation
      const spaceBelow = window.innerHeight - rect.bottom - 8;
      const spaceAbove = rect.top - 8;

      let top: number | string = rect.bottom + 8;
      let bottom: number | string = "auto";
      let availableHeight = spaceBelow;

      // If it doesn't fit below, and there's more room above, flip it UP
      if (spaceBelow < popupMaxHeight && spaceAbove > spaceBelow) {
        top = "auto";
        // Position it relative to the bottom of the screen to easily grow upwards
        bottom = window.innerHeight - rect.top + 8;
        availableHeight = spaceAbove;
      }

      // Dynamically constrain max-height so it never spills past the viewport edges
      const maxHeight = Math.max(100, Math.min(popupMaxHeight, availableHeight - padding));

      const newPopup: PopupState = { href, blockId, content, left, top, bottom, maxHeight };

      setPopups((prev) => {
        const next = prev.slice(0, currentLevel + 1);
        if (next.length > 0) {
          const last = next[next.length - 1];
          // Prevent exact duplicates firing
          if (last.href === href && last.blockId === blockId) return next;
        }
        return [...next, newPopup];
      });
    }, 400);
  };

  const handleMouseOut = (e: MouseEvent) => {
    const target = e.target as HTMLElement;
    const link = target.closest("a[href]");

    if (link && openTimer.current) clearTimeout(openTimer.current);

    if (closeAllTimer.current) clearTimeout(closeAllTimer.current);
    closeAllTimer.current = setTimeout(() => {
      setPopups([]);
    }, 300);
  };

  const handleClick = (e: MouseEvent) => {
    const target = (e.target as HTMLElement).closest("a[href]") as HTMLAnchorElement | null;
    if (!target) return;

    const href = target.getAttribute("href");
    if (!href) return;

    const isExternal = target.origin !== window.location.origin;

    if (!isExternal) {
      // UX FIX: Let the browser handle middle-clicks or Ctrl/Cmd-clicks naturally
      if (e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) {
        return;
      }

      e.preventDefault();
      setLocation(href);
      setPopups([]);

      const rawBlockId = target.getAttribute("data-block");
      const blockId = rawBlockId
        ? rawBlockId.startsWith("block-")
          ? rawBlockId
          : `block-${rawBlockId}`
        : null;
      if (blockId) {
        setTimeout(() => {
          const el = document.getElementById(blockId);
          if (el) {
            el.scrollIntoView({ behavior: "smooth", block: "center" });
            el.parentElement?.classList.add("bg-warning/20", "transition-colors", "duration-1000");
            setTimeout(() => el.parentElement?.classList.remove("bg-warning/20"), 2000);
          }
        }, 150);
      }
    }
  };

  return (
    <div
      className="relative w-full"
      onMouseOver={handleMouseOver}
      onMouseOut={handleMouseOut}
      onClick={handleClick}
    >
      <div className="w-full text-base-content" data-level="-1">
        {children}
      </div>

      {popups.map((popup, index) => (
        <div
          key={`${index}-${popup.href}-${popup.blockId}`}
          data-level={index}
          // Note: max-h-96 was removed from className as we now supply dynamic inline maxHeight.
          // max-w-[calc(100vw-2rem)] added to guarantee it squeezes correctly on ultra-thin mobile screens.
          className="card bg-base-100 shadow-xl border border-base-content/20 fixed z-50 w-80 md:w-96 max-w-[calc(100vw-2rem)] overflow-y-auto overscroll-contain rounded-box transition-opacity duration-200"
          style={{
            left: popup.left,
            top: popup.top,
            bottom: popup.bottom,
            maxHeight: popup.maxHeight,
          }}
        >
          <div className="card-body p-4" dangerouslySetInnerHTML={{ __html: popup.content }} />
        </div>
      ))}
    </div>
  );
}
