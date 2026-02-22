import { createContext, type ComponentChildren } from "preact"
import { useContext, useEffect, useState } from "preact/hooks"

const OnlineContext = createContext<boolean | null>(null)

export function OnlineStatusProvider({
  children,
}: {
  children: ComponentChildren
}) {
  // Assume online by default to avoid blocking initial renders
  const [isOnline, setIsOnline] = useState(true)

  useEffect(() => {
    // Set initial state based on browser
    setIsOnline(
      typeof navigator !== "undefined" ? navigator.onLine : true
    )

    const handleOnline = () => setIsOnline(true)
    const handleOffline = () => setIsOnline(false)

    window.addEventListener("online", handleOnline)
    window.addEventListener("offline", handleOffline)

    return () => {
      window.removeEventListener("online", handleOnline)
      window.removeEventListener("offline", handleOffline)
    }
  }, [])

  return (
    <OnlineContext.Provider value={isOnline}>
      {children}
    </OnlineContext.Provider>
  )
}

export function useOnlineStatus() {
  const online = useContext(OnlineContext)

  // 3. Safety check: ensure the hook is used inside the Provider
  if (online === null) {
    throw new Error(
      "useOnlineStatus must be used within a OnlineStatusProvider"
    )
  }

  return online
}
