import { Route, Router, Switch } from "wouter-preact"
import { useStrictHashLocation } from "./lib/hashrouter-path-sanitizer"
import RootLayout from "./components/layouts/root-layout"
import HomePage from "./components/pages/home"
import AccountPage from "./components/pages/account"
import TypographyPage from "./components/pages/typography"

export function App() {
  return (
    <Router hook={useStrictHashLocation}>
      <RootLayout>
        <Switch>
          <Route path="/" component={HomePage} />

          <Route path="/account" component={AccountPage} />

          <Route path="/typography" component={TypographyPage} />

          <Route>404</Route>
        </Switch>
      </RootLayout>
    </Router>
  )
}
