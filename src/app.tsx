import { Route, Router } from 'wouter-preact';
import { useHashLocation } from 'wouter-preact/use-hash-location';

function HomePage() {
  return (
    <></>
  )
}

export function App() {
  return (
    <div>
      <Router hook={useHashLocation}>
        <Route path="/" component={HomePage}>
        </Route>
      </Router>
    </div>
  );
}
