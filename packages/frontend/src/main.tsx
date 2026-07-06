import { render } from "preact";
import { App } from "./app.tsx";
import { ViemProvider } from "./components/providers/viem-provider.tsx";
import { OnlineStatusProvider } from "./components/providers/network-status-provider.tsx";
import { WalletProvider } from "./components/providers/viem-wallet-provider.tsx";
import "./index.css";
import { ChainProvider } from "./components/providers/chain-provider.tsx";
import { installGlobalErrorHooks } from "./lib/global-error-hooks.ts";

installGlobalErrorHooks();

render(
  <OnlineStatusProvider>
    <ChainProvider>
      <ViemProvider>
        <WalletProvider>
          <App />
        </WalletProvider>
      </ViemProvider>
    </ChainProvider>
  </OnlineStatusProvider>,
  document.getElementById("app")!
);
