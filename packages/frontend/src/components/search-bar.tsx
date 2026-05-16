import { useRef, useEffect, useState } from "preact/hooks"
import { Link } from "wouter-preact"

// Sample data for the tags
const FRUITS = [
  "Apple",
  "Banana",
  "Orange",
  "Mango",
  "Pineapple",
  "Strawberry",
  "Grape",
  "Watermelon",
  "Peach",
  "Pear",
  "Cherry",
  "Blueberry",
  "Raspberry",
  "Kiwi",
  "Lemon",
  "Lime",
  "Coconut",
]

// Sample data for results
const SAMPLE_RESULTS = [
  { id: 1, title: "How to peel a Pineapple", category: "Guide" },
  { id: 2, title: "Best Apple Pie Recipes", category: "Recipe" },
  { id: 3, title: "Order Fresh Bananas", category: "Store" },
  { id: 4, title: "How to peel a Pineapple", category: "Guide" },
  { id: 5, title: "Best Apple Pie Recipes", category: "Recipe" },
  { id: 6, title: "Order Fresh Bananas", category: "Store" },
  { id: 7, title: "How to peel a Pineapple", category: "Guide" },
  { id: 8, title: "Best Apple Pie Recipes", category: "Recipe" },
  { id: 9, title: "Order Fresh Bananas", category: "Store" },
]

export default function SearchBar() {
  const inputRef = useRef<HTMLInputElement>(null)
  const [isFocused, setIsFocused] = useState(false)

  // Keyboard shortcut logic
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === "/") {
        const el = inputRef.current
        if (!el || el.offsetParent === null) return

        const target = e.target as HTMLElement

        if (
          target.tagName === "TEXTAREA" ||
          target.isContentEditable
        )
          return

        if (target.tagName === "INPUT") {
          const t = (target as HTMLInputElement).type
          const safeTypes = [
            "checkbox",
            "radio",
            "range",
            "button",
            "submit",
            "reset",
            "file",
            "color",
          ]
          if (!safeTypes.includes(t)) return
        }

        e.preventDefault()
        el.focus()
      }
    }

    document.addEventListener("keydown", handleKeyDown)
    return () =>
      document.removeEventListener("keydown", handleKeyDown)
  }, [])

  return (
    <div className="flex -my-2 items-center justify-self-center ml-auto mr-4 lg:mx-0 lg:w-full relative">
      {/* 1. Mobile View: Square Button Link */}
      <div className="flex lg:hidden ">
        <Link
          href="/listings"
          className="btn btn-sm btn-square btn-primary"
          aria-label="Search"
        >
          <svg
            className="h-7 w-7 stroke-2"
            xmlns="http://www.w3.org/2000/svg"
            viewBox="0 0 24 24"
          >
            <g
              strokeLinejoin="round"
              strokeLinecap="round"
              strokeWidth="2.5"
              fill="none"
              stroke="currentColor"
            >
              <circle cx="11" cy="11" r="8"></circle>
              <path d="m21 21-4.3-4.3"></path>
            </g>
          </svg>
        </Link>
      </div>

      {/* 2. Desktop View: Expandable Input */}
      <div className="hidden lg:flex flex-col w-full relative group">
        {/* Search Input Label */}
        <label
          className={`input input-bordered flex items-center gap-2 w-full focus-within:outline-none
            ${isFocused ? "rounded-b-none border-b-transparent shadow-sm z-50" : ""}
          `}
        >
          <svg
            className="h-[1.125em] opacity-70"
            xmlns="http://www.w3.org/2000/svg"
            viewBox="0 0 24 24"
          >
            <g
              strokeLinejoin="round"
              strokeLinecap="round"
              strokeWidth="2.5"
              fill="none"
              stroke="currentColor"
            >
              <circle cx="11" cy="11" r="8"></circle>
              <path d="m21 21-4.3-4.3"></path>
            </g>
          </svg>
          <input
            ref={inputRef}
            type="search"
            className="grow"
            placeholder="Search for Information You'd Like to Buy"
            onFocus={() => setIsFocused(true)}
            onBlur={() => setIsFocused(false)}
          />
          <kbd className="kbd kbd-sm opacity-70">/</kbd>
        </label>

        {/* Dropdown / Extension */}
        {isFocused && (
          <div
            className="absolute top-full left-0 w-full -mt-px bg-base-100 border border-t-0 border-base-content rounded-b-box shadow-lg z-50 overflow-hidden"
            // PreventBlur allows clicking inside the dropdown without closing it immediately
            onMouseDown={(e) => e.preventDefault()}
          >
            <div className="px-4 pb-4 pt-1 space-y-4 max-h-[60vh] overflow-y-auto overscroll-contain">
              {/* Section A: Selectable Tags */}
              <div className="flex flex-col space-y-2">
                <span className="footer-title text-sm">
                  Popular Tags
                </span>
                <div className="flex flex-wrap gap-2">
                  {FRUITS.map((fruit) => (
                    <button
                      key={fruit}
                      className="badge badge-outline hover:badge-accent cursor-pointer transition-colors"
                      onClick={() => {
                        // Handle tag click (e.g., set input value)
                        if (inputRef.current)
                          inputRef.current.value = fruit
                        // Optional: keep focus or submit
                      }}
                    >
                      {fruit}
                    </button>
                  ))}
                </div>
              </div>

              <div className="divider my-0"></div>

              {/* Section B: Search Results */}
              <div className="flex flex-col space-y-2">
                <span className="footer-title text-sm">
                  Results
                </span>
                <ul className="menu bg-base-100 p-0 [&_li>*]:rounded-btn">
                  {SAMPLE_RESULTS.map((result) => (
                    <li key={result.id}>
                      <Link
                        href="#"
                        className="flex justify-between gap-4"
                      >
                        <span>{result.title}</span>
                        <span className="badge badge-ghost badge-sm">
                          {result.category}
                        </span>
                      </Link>
                    </li>
                  ))}
                  {/* Empty state fallback */}
                  {SAMPLE_RESULTS.length === 0 && (
                    <div className="text-sm opacity-60 italic px-2">
                      No results found
                    </div>
                  )}
                </ul>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  )
}
