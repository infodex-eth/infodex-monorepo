import { render } from "preact"
import "./index.css"
import { App } from "./app.tsx"
import { ViemProvider } from "./lib/Wallet.tsx"

render(
  <ViemProvider>
    <App />
  </ViemProvider>,
  document.getElementById("app")!
)
