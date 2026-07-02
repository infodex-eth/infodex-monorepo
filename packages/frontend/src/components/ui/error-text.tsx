// Error-message text with the purged-upload guidance phrase upgraded to a
// router link. Publish errors travel as plain `Error.message` strings through
// `errMessage` into generic string state (status panel `phase.message`, the
// banner's `setError`), so a link can only be attached at render time —
// keyed on the exact literal `mapReadError` embeds (see lib/publish/upload.ts).

import { Link } from "wouter-preact";

import { PUBLISHED_LISTINGS_LINK_PHRASE } from "@/lib/publish";

export interface ErrorTextProps {
  message: string;
}

export function ErrorText({ message }: ErrorTextProps) {
  const idx = message.indexOf(PUBLISHED_LISTINGS_LINK_PHRASE);
  if (idx === -1) return <>{message}</>;
  return (
    <>
      {message.slice(0, idx)}
      <Link href="/account/published" class="link">
        {PUBLISHED_LISTINGS_LINK_PHRASE}
      </Link>
      {message.slice(idx + PUBLISHED_LISTINGS_LINK_PHRASE.length)}
    </>
  );
}
