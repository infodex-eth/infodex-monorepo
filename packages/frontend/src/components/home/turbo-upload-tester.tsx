// Turbo upload tester (home-page diagnostic).
//
// Uploads a single small Markdown file (< 100 KiB → Turbo's free tier) with a
// throwaway, unfunded ephemeral key, then probes serve-by-id (`/raw/<id>`)
// against EVERY gateway the real read path races (`SERVE_BY_ID_GATEWAYS`),
// unioned with the hosts Turbo reports for the item (`dataCaches` ∪
// `fastFinalityIndexes`). Each row shows whether that gateway resolved the fresh
// upload and how fast — so the contrast between turbo-gateway.com (the bundler's
// optimistic cache, instant when healthy) and arweave.net (always-on fallback,
// resolves once propagated) is visible, and a degraded gateway is obvious at a
// glance. Purely a manual health probe; it is NOT wired into the publish flow.
// Works on any chain because a free upload needs no payment.
//
// The Turbo SDK chunk only loads on the first Upload click
// (`uploadPublicFileFree` defers the dynamic import); `fetchByIdRaw` pulls in
// only the lightweight `fetch.ts` / `gateways.ts` / `erc1497.ts` modules (no
// FHE / arbundles), keeping the home page's load budget intact.

import { useCallback, useState } from "preact/hooks";
import type { TargetedEvent } from "preact";

import { BusyButton } from "@/components/ui";
import { FREE_UPLOAD_MAX_BYTES, uploadPublicFileFree } from "@/lib/publish/turbo";
import { fetchByIdRaw } from "@/lib/arweave/fetch";
import { SERVE_BY_ID_GATEWAYS } from "@/lib/arweave/gateways";

type Probe =
  | { status: "probing"; elapsedMs: number }
  | { status: "resolved"; elapsedMs: number }
  | { status: "failed"; elapsedMs: number };

type State =
  | { kind: "idle" }
  | { kind: "uploading" }
  | {
      kind: "done";
      id: string;
      dataCaches: string[];
      fastFinalityIndexes: string[];
      // Insertion-ordered: SERVE_BY_ID_GATEWAYS first, then any extra Turbo hosts.
      probes: Record<string, Probe>;
    }
  | { kind: "error"; message: string };

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  return `${(n / 1024).toFixed(1)} KiB`;
}

function probeLabel(p: Probe): string {
  switch (p.status) {
    case "resolved":
      return `✅ resolved in ${p.elapsedMs} ms`;
    case "failed":
      return `⚠️ not resolved within ${(p.elapsedMs / 1000).toFixed(1)}s`;
    case "probing":
      return `⏳ probing… ${(p.elapsedMs / 1000).toFixed(1)}s`;
  }
}

function list(values: string[]): string {
  return values.length > 0 ? values.join(", ") : "—";
}

/** `https://` + trailing-slash normalised, so list/constant variants of the
 *  same host (e.g. `turbo-gateway.com` vs `https://turbo-gateway.com/`) dedupe. */
function normalizeGateway(g: string): string {
  const s = g.trim();
  const withScheme = /^https?:\/\//.test(s) ? s : `https://${s}`;
  return withScheme.replace(/\/+$/, "");
}

/** Strip the scheme for compact display (`https://x` → `x`). */
function hostOf(gateway: string): string {
  return gateway.replace(/^https?:\/\//, "");
}

/** Union of gateway lists, normalised + deduped, preserving first-seen order. */
function uniqueGateways(...lists: readonly string[][]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const candidates of lists) {
    for (const g of candidates) {
      if (!g) continue;
      const n = normalizeGateway(g);
      if (!seen.has(n)) {
        seen.add(n);
        out.push(n);
      }
    }
  }
  return out;
}

export function TurboUploadTester() {
  const [file, setFile] = useState<File | null>(null);
  const [state, setState] = useState<State>({ kind: "idle" });

  const tooBig = file !== null && file.size > FREE_UPLOAD_MAX_BYTES;
  const probing =
    state.kind === "done" && Object.values(state.probes).some((p) => p.status === "probing");
  const busy = state.kind === "uploading" || probing;

  function onPick(e: TargetedEvent<HTMLInputElement, Event>) {
    setFile(e.currentTarget.files?.[0] ?? null);
    setState({ kind: "idle" });
  }

  const onUpload = useCallback(async () => {
    if (!file || tooBig) return;

    setState({ kind: "uploading" });
    let uploaded: Awaited<ReturnType<typeof uploadPublicFileFree>>;
    try {
      uploaded = await uploadPublicFileFree({ file, contentType: file.type || "text/markdown" });
    } catch (err) {
      setState({ kind: "error", message: err instanceof Error ? err.message : String(err) });
      return;
    }

    const { id, dataCaches, fastFinalityIndexes } = uploaded;
    // Probe every gateway the read path races, plus any extra host Turbo says
    // holds the item — the union the real resolver could benefit from.
    const gateways = uniqueGateways([...SERVE_BY_ID_GATEWAYS], dataCaches, fastFinalityIndexes);

    const start = performance.now();
    const sinceStart = () => Math.round(performance.now() - start);

    const probes: Record<string, Probe> = {};
    for (const g of gateways) probes[g] = { status: "probing", elapsedMs: 0 };
    setState({ kind: "done", id, dataCaches, fastFinalityIndexes, probes });

    // Live clock: keep ticking the elapsed time on any gateway still probing.
    const tick = setInterval(() => {
      setState((s) => {
        if (s.kind !== "done") return s;
        const ms = sinceStart();
        const next: Record<string, Probe> = {};
        for (const [g, p] of Object.entries(s.probes)) {
          next[g] = p.status === "probing" ? { status: "probing", elapsedMs: ms } : p;
        }
        return { ...s, probes: next };
      });
    }, 200);

    const settle = (gateway: string, ok: boolean) => {
      const probe: Probe = { status: ok ? "resolved" : "failed", elapsedMs: sinceStart() };
      setState((s) =>
        s.kind === "done" ? { ...s, probes: { ...s.probes, [gateway]: probe } } : s
      );
    };

    // Each probe uses serve-by-id (`/raw/<id>`) with back-off retry. A healthy
    // turbo-gateway.com resolves in seconds; arweave.net usually exhausts its
    // attempts while still propagating — that contrast is the whole point.
    await Promise.allSettled(
      gateways.map((gateway) =>
        fetchByIdRaw(id, { gateway }).then(
          () => settle(gateway, true),
          () => settle(gateway, false)
        )
      )
    );

    clearInterval(tick);
  }, [file, tooBig]);

  return (
    <div class="card bg-base-200 my-6">
      <div class="card-body gap-3">
        <h2 class="card-title">Turbo upload tester</h2>
        <p class="text-sm text-base-content/70">
          Upload a single Markdown file (&lt; 100 KiB, free tier) and watch it resolve by id (
          <code>/raw/&lt;id&gt;</code>) across every gateway the read path races — plus any host
          Turbo reports in <code>dataCaches</code> / <code>fastFinalityIndexes</code>.
        </p>

        <input
          type="file"
          class="file-input file-input-bordered w-full max-w-md"
          disabled={busy}
          onChange={onPick}
        />

        {file && (
          <p class="text-sm">
            <span class="font-mono break-all">{file.name}</span>
            <span class="text-base-content/60"> — {formatBytes(file.size)}</span>
            {tooBig && <span class="text-error"> · over the 100 KiB free limit</span>}
          </p>
        )}

        <div class="card-actions">
          <BusyButton
            busy={busy}
            disabled={!file || tooBig || busy}
            class="btn-primary"
            spinnerClass="loading-sm"
            onClick={onUpload}
          >
            {state.kind === "uploading"
              ? "Uploading…"
              : probing
                ? "Checking gateways…"
                : "Upload to Turbo"}
          </BusyButton>
        </div>

        {state.kind === "error" && (
          <div class="alert alert-error py-2">
            <span class="break-all">{state.message}</span>
          </div>
        )}

        {state.kind === "done" && (
          <div class="flex flex-col gap-2 text-sm">
            <div class="break-all">
              <span class="text-base-content/60">id: </span>
              <span class="font-mono">{state.id}</span>
            </div>

            <div class="break-all">
              <span class="text-base-content/60">fastFinalityIndexes: </span>
              <span class="font-mono">{list(state.fastFinalityIndexes)}</span>
            </div>
            <div class="break-all">
              <span class="text-base-content/60">dataCaches: </span>
              <span class="font-mono">{list(state.dataCaches)}</span>
            </div>

            <div class="mt-1 flex flex-col gap-0.5">
              {Object.entries(state.probes).map(([g, p]) => (
                <div key={g}>
                  <span class="text-base-content/60">{hostOf(g)} (serve-by-id): </span>
                  {probeLabel(p)}
                </div>
              ))}
            </div>

            <p class="text-sm text-base-content/50">
              Each row races <code>/raw/&lt;id&gt;</code> against one gateway. turbo-gateway.com is
              the bundler's optimistic cache — instant when healthy, but it 503s / times out when
              degraded; arweave.net is the always-on fallback (serves by id once propagated). A 503
              right after upload (cache warming / rate limit) and a 302 → sandbox subdomain redirect
              are normal — we retry by id with back-off.
            </p>

            <div class="break-all flex flex-col gap-0.5">
              {Object.keys(state.probes).map((g) => (
                <div key={g}>
                  <a
                    class="link link-primary font-mono"
                    href={`${g}/raw/${state.id}`}
                    target="_blank"
                    rel="noreferrer"
                  >
                    {hostOf(g)}/raw/{state.id}
                  </a>
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
