// Gateway-resilient profile image (M23.11). Profile avatar/backdrop URLs are
// either pasted third-party links OR `https://arweave.net/<id>` URLs produced by
// the in-app uploader. For the latter we must NOT trust a single gateway (the
// rest of the app races turbo-gateway.com + arweave.net by id for exactly this
// reason — turbo-gateway.com is a degraded SPOF), so a permaweb URL is resolved
// by racing `fetchByIdRaw` across `SERVE_BY_ID_GATEWAYS` and rendered from a blob
// object URL. A non-permaweb URL is rendered as a plain `<img>` (hide on error).
//
// Lifecycle mirrors `buy-panel.tsx`'s object-URL handling + `fetchEvidence`'s
// gateway race: an `AbortController` cancels the losing legs, the created object
// URL is revoked in the effect cleanup, and a `cancelled` guard prevents a
// post-unmount `setState`.

import { useEffect, useState } from "preact/hooks";

import { fetchByIdRaw, isPermawebUrl, parseArweaveId } from "@/lib/arweave/fetch";
import { SERVE_BY_ID_GATEWAYS } from "@/lib/arweave/gateways";
import { safeHttpUrl } from "@/lib/url";
import { Skeleton } from "@/components/ui";

interface Props {
  src: string;
  alt?: string;
  class?: string;
}

/** Hide a dead image rather than showing a broken-image icon. */
function hideOnError(e: Event) {
  (e.currentTarget as HTMLImageElement).style.display = "none";
}

export function ArweaveImage({ src, alt = "", class: className }: Props) {
  const permaweb = isPermawebUrl(src);
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    if (!permaweb || !src) return;
    const id = parseArweaveId(src);
    if (!id) {
      setFailed(true);
      return;
    }
    let cancelled = false;
    let createdUrl: string | null = null;
    const ctl = new AbortController();
    setObjectUrl(null);
    setFailed(false);
    (async () => {
      try {
        const res = await Promise.any(
          SERVE_BY_ID_GATEWAYS.map((gateway) => fetchByIdRaw(id, { gateway, signal: ctl.signal }))
        );
        const blob = await res.blob();
        // Winner's body captured — cancel the losing gateway legs so a slow leg
        // doesn't keep retrying behind an already-rendered image. Safe: the
        // winning response detached from this signal once its headers arrived.
        ctl.abort();
        if (cancelled) return;
        createdUrl = URL.createObjectURL(blob);
        setObjectUrl(createdUrl);
      } catch {
        if (!cancelled) setFailed(true);
      }
    })();
    return () => {
      cancelled = true;
      ctl.abort();
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [permaweb, src]);

  if (!src || failed) return null;

  // Pasted third-party URL — load directly; on a dead link, hide. Validate the URL
  // in the component itself (defense-in-depth, L5): a non-http(s) scheme
  // (`javascript:` / `data:` / …) must never reach `<img src>`, even though callers
  // already pass `safePermawebUrl`-validated values and the build CSP `img-src`
  // also gates this. A rejected URL renders nothing.
  if (!permaweb) {
    const httpSrc = safeHttpUrl(src);
    if (!httpSrc) return null;
    return <img src={httpSrc} alt={alt} class={className} onError={hideOnError} />;
  }

  // Permaweb URL still resolving via the gateway race. Reserve the FINAL box
  // (sized by `className`) with a skeleton placeholder instead of rendering
  // nothing, so the late-arriving blob fills a pre-existing slot rather than
  // popping in and shoving its neighbours. The page gate can't cover this: the
  // byte-fetch only starts once this mounts — after the page has painted.
  if (!objectUrl) return <Skeleton class={className} />;
  return <img src={objectUrl} alt={alt} class={className} />;
}
