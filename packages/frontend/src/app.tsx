import { Route, Router, Switch, Redirect } from "wouter-preact";
import { useStrictHashLocation } from "./lib/hashrouter-path-sanitizer";
import RootLayout from "./components/layouts/root-layout";
import HomePage from "./components/pages/home";
import AccountPageLayout from "./components/pages/account";
import TypographyPage from "./components/pages/typography";
import NotePage from "./components/pages/note-page";
import ListingsPage from "./components/pages/listings";
import ListingDetailPage from "./components/pages/listing-detail";
import PublishPage from "./components/pages/publish";
import { MyListingsSection } from "./components/listings/my-listings-section";
import { PurchasedListingsSection } from "./components/listings/purchased-listings-section";

export function App() {
  return (
    <Router hook={useStrictHashLocation}>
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

          <Route path="/typography" component={TypographyPage} />

          <Route path="/listings" component={ListingsPage} />

          <Route path="/listings/:listingIdx" component={ListingDetailPage} />

          <Route path="/publish" component={PublishPage} />

          <Route path="/notes/:slug" component={NotePage} />

          <Route>404</Route>
        </Switch>
      </RootLayout>
    </Router>
  );
}
