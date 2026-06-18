// Shared in-app renderer for `SECURITY-LIMITATIONS.md` §1–§4 — the four v1
// trust / decentralization / privacy limitations the marketplace discloses up
// front (centralized verdicts, permanent juror FHE ACL, deferred reputation
// exposure-netting residual, no juror slashing). Display-only, no chain gate.
//
// One shared component (M22.7.2 / D4) mounted on BOTH surfaces it concerns:
// the buy panel (listing detail) and the dispute surface (purchased tab), so
// buyers and sellers see the same honest disclosure. Collapsed by default
// (pure-CSS DaisyUI `collapse`, no state) so it stays additive and never
// crowds the primary CTA.

interface Limitation {
  readonly title: string;
  readonly body: string;
}

/** Condensed from `SECURITY-LIMITATIONS.md` §1–§4 (the public companion to
 *  `SECURITY_REMEDIATION_SPEC.md`). Order + numbering track that doc. */
const LIMITATIONS: readonly Limitation[] = [
  {
    title: "1. Verdicts are centralized",
    body:
      "The v1 court is exactly {admin, ai1, ai2} — the platform admin plus two admin-controlled AI " +
      "oracles — deciding every dispute by a 2-of-3 quorum. Trustless finalization secures the tally, " +
      "not the votes: the platform still casts every vote. An independent, staked juror pool arrives " +
      "in v2 (M19).",
  },
  {
    title: "2. Jurors can decrypt your content — permanently",
    body:
      "To rule, a juror is granted decryption access to the disputed listing's content, and in v1 that " +
      "access is never revoked. Because the jurors are the platform, listing content is not confidential " +
      "from the platform operator. Don't publish anything you're unwilling to disclose to the operator.",
  },
  {
    title: "3. Reputation soft-signal can overstate backing",
    body:
      "Your hard guarantee — the per-escrow coverage you reserve at buy — is always honest and " +
      "un-dilutable. The soft cross-listing reputation signal can overstate a listing's slashable " +
      "backing until per-publisher exposure-netting lands (M19). For a hard guarantee, rely on the " +
      "coverage you reserve at buy.",
  },
  {
    title: "4. Jurors are not slashed in v1",
    body:
      "There is no on-chain juror slashing yet — non-participating or minority jurors aren't penalised. " +
      "This is inert in v1 (the court is unstaked platform bots) and becomes a live gap only once jurors " +
      "are independent and staked (M17 / M18 / M19).",
  },
];

/** Optional `class` (Preact attribute name) lets each mount space itself. */
export function SecurityLimitations({ class: className = "" }: { class?: string }) {
  return (
    <div class={`collapse collapse-arrow border border-base-300 rounded-box ${className}`}>
      <input type="checkbox" aria-label="Toggle v1 security limitations" />
      <div class="collapse-title text-sm font-medium">
        v1 security limitations — what this marketplace does not yet guarantee
      </div>
      <div class="collapse-content text-sm">
        <ul class="m-0 flex flex-col gap-2 p-0">
          {LIMITATIONS.map((l) => (
            <li key={l.title} class="list-none">
              <span class="font-semibold">{l.title}.</span>{" "}
              <span class="text-base-content/80">{l.body}</span>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
