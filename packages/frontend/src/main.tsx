import { render } from "preact";
import { App } from "./app.tsx";
import { ViemProvider } from "./components/providers/viem-provider.tsx";
import { OnlineStatusProvider } from "./components/providers/network-status-provider.tsx";
import { WalletProvider } from "./components/providers/viem-wallet-provider.tsx";
import "./index.css";
import { ChainProvider } from "./components/providers/chain-provider.tsx";
import { installGlobalErrorHooks } from "./lib/global-error-hooks.ts";
import { cleanupStaleServiceWorkers } from "./lib/dev-sw-cleanup.ts";

installGlobalErrorHooks();
cleanupStaleServiceWorkers();

const container = document.getElementById("app");
if (container) {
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
    container
  );
} else {
  console.error(
    "[main] #app mount node missing — served document is not this app's index.html (stale service worker?)"
  );
}
