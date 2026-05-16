import { createContext, type ComponentChildren } from "preact";
import { useContext, useEffect, useState } from "preact/hooks";

const OnlineContext = createContext<boolean | null>(null);

// 1. Create a reliable check using an actual network request
async function verifyConnection(): Promise<boolean> {
  try {
    // Ping a small, static asset on your own server (e.g., favicon) or a dedicated /ping endpoint.
    // - cache-busting query param (?_t=) prevents the browser from returning a cached response.
    // - "HEAD" method tells the server to only send HTTP headers, saving data/bandwidth.
    const url = `/favicon.ico?_t=${Date.now()}`;
    const response = await fetch(url, {
      method: "HEAD",
      cache: "no-store",
    });

    return response.ok; // Returns true if we get a successful 2xx status code
  } catch (error) {
    // If the fetch fails entirely (e.g., TypeError: Failed to fetch), we are truly offline
    return false;
  }
}

export function OnlineStatusProvider({ children }: { children: ComponentChildren }) {
  const [isOnline, setIsOnline] = useState(true);

  useEffect(() => {
    let isMounted = true;

    // 2. Wrap the check in a function that safely updates state
    const updateOnlineStatus = async () => {
      const actualStatus = await verifyConnection();
      if (isMounted) {
        setIsOnline(actualStatus);
      }
    };

    // Verify actual status immediately on mount
    updateOnlineStatus();

    // 3. Use the browser events ONLY as triggers to perform our manual verification
    window.addEventListener("online", updateOnlineStatus);
    window.addEventListener("offline", updateOnlineStatus);

    // Optional Pro-Tip: Network drops can happen silently without the browser
    // firing an 'offline' event. Polling every X seconds acts as a great safety net.
    const interval = setInterval(updateOnlineStatus, 15000);

    return () => {
      isMounted = false;
      window.removeEventListener("online", updateOnlineStatus);
      window.removeEventListener("offline", updateOnlineStatus);
      clearInterval(interval);
    };
  }, []);

  return <OnlineContext.Provider value={isOnline}>{children}</OnlineContext.Provider>;
}

export function useOnlineStatus() {
  const online = useContext(OnlineContext);

  if (online === null) {
    throw new Error("useOnlineStatus must be used within an OnlineStatusProvider");
  }

  return online;
}
