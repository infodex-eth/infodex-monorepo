import { Route, Router, Switch } from "wouter-preact"
import RootLayout from "./components/root-layout"
import HomePage from "./components/pages/home"
import { useStrictHashLocation } from "./lib/router-hook"

export function App() {
  return (
    <Router hook={useStrictHashLocation}>
      <RootLayout>
        <Switch>
          <Route path="/" component={HomePage}></Route>

          <Route>404</Route>
        </Switch>
      </RootLayout>
    </Router>
  )
}
