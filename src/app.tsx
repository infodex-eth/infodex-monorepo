import type { ComponentChildren } from "preact"
import { Link, Route, Router, Switch } from "wouter-preact"
import { useHashLocation } from "wouter-preact/use-hash-location"
import ThemeToggle from "./components/theme-toggle"
import { useViem } from "./lib/Wallet"
import { useEffect, useState } from "preact/hooks"

function Logo() {
  return (
    <Link to="/" className="link-hover text-3xl font-serif">
      InfoDEX
    </Link>
  )
}

function Listings() {
  return (
    <Link to="/listings" className="link-hover text-lg">
      Listings
    </Link>
  )
}

function Publish() {
  return (
    <Link to="/publish" className="link-hover text-lg">
      Publish
    </Link>
  )
}

function Account() {
  return (
    <button className="btn btn-sm btn-primary btn-square border-2">
      <svg
        className="h-7 w-8 stroke-current stroke-2"
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 24 24"
        fill="none"
      >
        <circle cx="12" cy="7.25" r="5.73" />
        <path d="M1.5,23.48l.37-2.05A10.3,10.3,0,0,1,12,13h0a10.3,10.3,0,0,1,10.13,8.45l.37,2.05" />
      </svg>
    </button>
  )
}

function ConnectWallet() {
  return (
    <button className="btn btn-sm btn-primary text-lg">
      Connect
      <svg
        className="h-8 w-8 fill-current"
        xmlns="http://www.w3.org/2000/svg"
        viewBox="0 0 24 24"
      >
        <path d="M19 4H5a3 3 0 0 0-3 3v10a3 3 0 0 0 3 3h14a3 3 0 0 0 3-3V7a3 3 0 0 0-3-3zm1 10.3H17a2.3 2.3 0 0 1 0-4.6h3zM20 8H17a4 4 0 0 0 0 8h3v1a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h14a1 1 0 0 1 1 1zm-4 4a1 1 0 1 0 1-1 1 1 0 0 0-1 1z" />
      </svg>
    </button>
  )
}

function Header() {
  return (
    <header className="sticky top-0 z-50 bg-base-100 border-b border-base-300 shadow-sm">
      <div className="navbar max-w-7xl mx-auto px-6">
        <Logo />
        <div className="flex flex-row pl-8 space-x-4">
          <Listings />
          <Publish />
        </div>

        {/* Pushes everything after it to the right */}
        <div className="flex-1" />

        <div className="flex flex-row pr-4 space-x-4 items-center">
          <ThemeToggle />
          <Account />
        </div>
        <ConnectWallet />
      </div>
    </header>
  )
}

function Footer() {
  return <>Foot</>
}

function RootLayout({ children }: { children: ComponentChildren }) {
  return (
    <>
      <Header />

      {/* Add this wrapper so content starts below the sticky header */}
      <div className="max-w-7xl mx-auto px-6 pt-4">
        {/* 4rem = 64px – matches typical navbar height */}
        {children}
      </div>

      <Footer />
    </>
  )
}

function HomePage() {
  const client = useViem()
  const [blockNum, setBlockNum] = useState(0n)

  useEffect(() => {
    client.getBlockNumber().then(setBlockNum)
  }, [])

  return <h3>Current block number: {blockNum}</h3>
}

function useStrictHashLocation() {
  const { pathname, hash, search } = window.location

  // Replace repeating slashes in a path with a single slash (/)
  let cleanPath = pathname.replace(/\/+/g, "/")
  if (
    cleanPath !== "/" ||
    pathname !== cleanPath ||
    !hash.startsWith("#/")
  ) {
    // Construct a new path that is a proper, normalized hash route.
    let newPath = `/#${cleanPath}${search}`
    // Replace currect state in browser history so that back and forward buttons works properly.
    window.history.replaceState(null, "", newPath)
  }

  return useHashLocation()
}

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
