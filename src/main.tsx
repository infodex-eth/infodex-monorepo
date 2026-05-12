import { render } from "preact";
import { App } from "./app.tsx";
import { ViemProvider } from "./components/providers/viem-provider.tsx";
import { OnlineStatusProvider } from "./components/providers/network-status-provider.tsx";
import { WalletProvider } from "./components/providers/viem-wallet-provider.tsx";
import "./index.css";
import { TurboProvider } from "./components/providers/turbo-provider.tsx";
import { ChainProvider } from "./components/providers/chain-provider.tsx";

render(
  <OnlineStatusProvider>
    <ChainProvider>
      <ViemProvider>
        <WalletProvider>
          <TurboProvider>
            <App />
          </TurboProvider>
        </WalletProvider>
      </ViemProvider>
    </ChainProvider>
  </OnlineStatusProvider>,
  document.getElementById("app")!
);
