import { render } from "preact"
import { App } from "./app.tsx"
import { ViemProvider } from "./components/providers/viem-provider.tsx"
import { OnlineStatusProvider } from "./components/providers/network-status-provider.tsx"
import { WalletProvider } from "./components/providers/viem-wallet-provider.tsx"
import "./index.css"

render(
  <OnlineStatusProvider>
    <ViemProvider>
      <WalletProvider>
        <App />
      </WalletProvider>
    </ViemProvider>
  </OnlineStatusProvider>,
  document.getElementById("app")!
)
