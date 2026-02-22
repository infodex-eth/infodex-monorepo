import { render } from "preact"
import "./index.css"
import { App } from "./app.tsx"
import { ViemProvider } from "./components/providers/wallet.tsx"
import { OnlineStatusProvider } from "./components/providers/network-status-provider.tsx"

render(
  <OnlineStatusProvider>
    <ViemProvider>
      <App />
    </ViemProvider>
  </OnlineStatusProvider>,
  document.getElementById("app")!
)
