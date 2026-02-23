import { useHashLocation } from "wouter-preact/use-hash-location"

export function useStrictHashLocation() {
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
