import { Route, Router, Switch } from "wouter-preact";
import { useStrictHashLocation } from "./lib/hashrouter-path-sanitizer";
import RootLayout from "./components/layouts/root-layout";
import HomePage from "./components/pages/home";
import AccountPage from "./components/pages/account";
import TypographyPage from "./components/pages/typography";
import NotePage from "./components/pages/note-page";
import ListingsPage from "./components/pages/listings";
import ListingDetailPage from "./components/pages/listing-detail";
import PublishPage from "./components/pages/publish";

export function App() {
  return (
    <Router hook={useStrictHashLocation}>
      <RootLayout>
        <Switch>
          <Route path="/" component={HomePage} />

          <Route path="/account" component={AccountPage} />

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
