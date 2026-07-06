import { Route, Router, Switch, Redirect, Link } from "wouter-preact";
import { useStrictHashLocation } from "./lib/hashrouter-path-sanitizer";
import { EmptyState } from "@/components/ui";
import { AppErrorBoundary } from "./components/app-error-boundary";
import RootLayout from "./components/layouts/root-layout";
import HomePage from "./components/pages/home";
import AccountPageLayout from "./components/pages/account";
import TypographyPage from "./components/pages/typography";
import NotePage from "./components/pages/note-page";
import ListingsPage from "./components/pages/listings";
import ListingDetailPage from "./components/pages/listing-detail";
import UserPage from "./components/pages/user";
import PublishPage from "./components/pages/publish";
import { MyListingsSection } from "./components/listings/my-listings-section";
import { PurchasedListingsSection } from "./components/listings/purchased-listings-section";
import { TurboUploadTester } from "./components/home/turbo-upload-tester";

export function App() {
  return (
    <Router hook={useStrictHashLocation}>
      {/* Inside the providers (main.tsx) and the Router, wrapping RootLayout:
          a throw in the header/nav or any page renders the styled fallback
          instead of white-paging the SPA. */}
      <AppErrorBoundary>
        <RootLayout>
          <Switch>
            <Route path="/" component={HomePage} />

            {/* Matches /account and /account/something, but not /accountABC */}
            <Route path={/^\/account(?:\/.*)?$/}>
              <AccountPageLayout>
                <Switch>
                  <Route path="/account/published" component={MyListingsSection} />
                  <Route path="/account/purchased" component={PurchasedListingsSection} />
                  <Redirect to="/account/published" replace />
                </Switch>
              </AccountPageLayout>
            </Route>

            {/* Dev-only living typography specimen (M24.1). `import.meta.env.DEV`
                is statically `false` in a production build, so Vite drops this
                branch and tree-shakes `TypographyPage` out of the shipped bundle —
                reachable only at `/#/typography` under `pnpm dev`. Same gate as
                `/dev/turbo` below; see docs/design-rules.md. */}
            {import.meta.env.DEV && <Route path="/typography" component={TypographyPage} />}

            <Route path="/listings" component={ListingsPage} />

            <Route path="/listings/:listingIdx" component={ListingDetailPage} />

            <Route path="/publish" component={PublishPage} />

            <Route path="/notes/:slug" component={NotePage} />

            {/* Publisher profile (M23.10) — the real target of every
                `/user/${publisher}` link in listing-card / listing-detail; before
                this it fell through to the 404 below. */}
            <Route path="/user/:address" component={UserPage} />

            {/* Dev-only: the Turbo/Arweave gateway health probe, relocated off the
                landing page (M23.7). `import.meta.env.DEV` is statically `false` in
                a production build, so Vite drops this branch and the route is
                absent from the shipped bundle — reachable only at `/#/dev/turbo`
                under `pnpm dev`. */}
            {import.meta.env.DEV && <Route path="/dev/turbo" component={TurboUploadTester} />}

            <Route>
              <div class="flex flex-col items-center justify-center min-h-[50vh]">
                <EmptyState title="Page not found" hint="That route doesn't exist or has moved.">
                  <Link href="/" class="btn btn-primary btn-sm">
                    Go home
                  </Link>
                </EmptyState>
              </div>
            </Route>
          </Switch>
        </RootLayout>
      </AppErrorBoundary>
    </Router>
  );
}
