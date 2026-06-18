// Store in IndexedDB because it supports BigInt natively.
import BigNumber from "bignumber.js";
import { get, set } from "idb-keyval";

export type CacheOptions = {
  ttlSeconds: number;
  forceRefresh?: boolean;
};

export type CachedSdk<T extends object> = T & {
  withCache: (options: CacheOptions) => T;
};

export function createCachedSdk<T extends object>(sdk: T, sdkName: string): CachedSdk<T> {
  const createProxy = (target: any, activeOptions?: CacheOptions): any => {
    return new Proxy(target, {
      get(target, prop, receiver) {
        if (prop === "withCache") {
          return (options: CacheOptions) => createProxy(target, options);
        }

        const originalValue = Reflect.get(target, prop, receiver);

        if (typeof originalValue === "function") {
          // No caching requested → transparent passthrough. Preserve the
          // method's native return shape so synchronous watchers (e.g.
          // watchBlockNumber) hand back their unwatch fn directly instead of a
          // Promise that wraps it.
          if (!activeOptions) {
            return (...args: any[]) => originalValue.apply(target, args);
          }
          return async (...args: any[]) => {
            if (!activeOptions) return originalValue.apply(target, args);

            const fnName = String(prop);
            const serializedArgs = JSON.stringify(args, (_, v) =>
              typeof v === "bigint" ? v.toString() : v
            );
            const cacheKey = `${sdkName}-${fnName}-${serializedArgs}`;

            const now = Date.now();
            let cachedWrapper = undefined;

            try {
              cachedWrapper = await get(cacheKey);
            } catch (e) {
              console.warn("DB Read Error", e);
            }

            // --- HIT CHECK ---
            if (cachedWrapper && !activeOptions.forceRefresh) {
              let { data, expiry } = cachedWrapper;
              const isOffline = typeof navigator !== "undefined" && !navigator.onLine;

              if (isOffline || now < expiry) {
                console.log(`[${sdkName}] IDB Hit: ${cacheKey} =`, data);

                // 2. RE-HYDRATION LOGIC
                // Check if this looks like a stripped BigNumber object
                if (data && data.c !== undefined && data.e !== undefined && data.s !== undefined) {
                  // Create a fresh instance and copy the internal state over
                  const restored = new BigNumber(0);
                  Object.assign(restored, data);
                  return restored;
                }

                return data;
              }
            }

            const result = await originalValue.apply(target, args);

            if (typeof result !== "function") {
              set(cacheKey, {
                data: result,
                expiry: now + activeOptions.ttlSeconds * 1000,
              }).catch((e) => console.error("DB Write Error", e));
            }

            return result;
          };
        }

        return originalValue;
      },
    });
  };

  return createProxy(sdk);
}
