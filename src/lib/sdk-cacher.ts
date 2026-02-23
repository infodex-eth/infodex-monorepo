// Store in IndexedDB because it supports BigInt natively.
import { get, set } from "idb-keyval"

export type CacheOptions = {
  ttlSeconds: number
  forceRefresh?: boolean
}

export type CachedSdk<T extends object> = T & {
  withCache: (options: CacheOptions) => T
}

/**
 * Returns a proxy to the passed SDK with additional withCache method.
 * Enables defining cache strategy per request.
 */
export function createCachedSdk<T extends object>(
  sdk: T,
  sdkName: string
): CachedSdk<T> {
  const createProxy = (
    target: any,
    activeOptions?: CacheOptions
  ): any => {
    return new Proxy(target, {
      get(target, prop, receiver) {
        // 1. Trap configuration
        if (prop === "withCache") {
          return (options: CacheOptions) =>
            createProxy(target, options)
        }

        const originalValue = Reflect.get(target, prop, receiver)

        // 2. Trap Function Calls
        if (typeof originalValue === "function") {
          return async (...args: any[]) => {
            // If no cache requested, pass through
            if (!activeOptions)
              return originalValue.apply(target, args)

            const fnName = String(prop)
            // Key: "viem-block-number-[123]"
            const serializedArgs = JSON.stringify(args, (_, v) =>
              typeof v === "bigint" ? v.toString() : v
            )
            const cacheKey = `${sdkName}-${fnName}-${serializedArgs}`

            // --- READ FROM INDEXED DB (Async) ---
            const now = Date.now()
            let cachedWrapper = undefined

            try {
              // IndexedDB supports BigInt natively! No parsing needed.
              cachedWrapper = await get(cacheKey)
            } catch (e) {
              console.warn("DB Read Error", e)
            }

            // --- HIT CHECK ---
            if (cachedWrapper && !activeOptions.forceRefresh) {
              const { data, expiry } = cachedWrapper
              const isOffline =
                typeof navigator !== "undefined" &&
                !navigator.onLine

              if (isOffline || now < expiry) {
                console.log(
                  `[${sdkName}] IDB Hit: ${cacheKey} =`,
                  data
                )
                return data // Returns actual BigInt, not a string
              }
            }

            // --- NETWORK CALL ---
            const result = await originalValue.apply(target, args)

            // --- WRITE TO INDEXED DB ---
            // Can't store functions
            if (typeof result !== "function") {
              set(cacheKey, {
                data: result,
                expiry: now + activeOptions.ttlSeconds * 1000,
              }).catch((e) => console.error("DB Write Error", e))
            }

            return result
          }
        }

        return originalValue
      },
    })
  }

  return createProxy(sdk)
}
