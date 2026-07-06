// App-wide render error boundary. The SPA previously had NONE: any render
// throw anywhere in the tree unmounted the whole Preact app into a blank,
// undiagnosable page. Mounted INSIDE the provider tree (app.tsx, wrapping
// RootLayout) so the DaisyUI theme and provider hooks are live when the
// fallback renders.

import { useErrorBoundary } from "preact/hooks";
import type { ComponentChildren } from "preact";

import { errMessage } from "@/lib/fmt";

export function AppErrorBoundary({ children }: { children: ComponentChildren }) {
  const [error] = useErrorBoundary((err) => {
    // Name the real cause in the console — the fallback shows only the short
    // message, and the crash class this replaces left nothing to diagnose.
    console.error("[app] render error caught by boundary:", err);
  });

  if (error !== undefined) {
    return (
      <div class="flex min-h-[60vh] items-center justify-center p-4">
        <div class="alert alert-error max-w-md flex-col items-start gap-3">
          <div>
            <h4 class="m-0">Something went wrong</h4>
            <p class="m-0 text-sm break-words">{errMessage(error)}</p>
          </div>
          <button
            type="button"
            class="btn btn-sm btn-neutral"
            // Full reload rather than resetError(): provider/router state may
            // be corrupt after a render throw, so re-mount the whole tree.
            onClick={() => window.location.reload()}
          >
            Reload
          </button>
        </div>
      </div>
    );
  }

  return <>{children}</>;
}
