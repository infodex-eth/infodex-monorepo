// Info "(i)" glyph for the Tooltip trigger (M25.2 D4). Stroked with
// `currentColor` so it inherits the trigger's text color; size via `className`.
export function InfoIcon({ className = "h-4 w-4" }) {
  return (
    <svg
      className={className}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="2"
      stroke-linecap="round"
      stroke-linejoin="round"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <circle cx="12" cy="12" r="10" />
      <line x1="12" y1="16" x2="12" y2="12" />
      <line x1="12" y1="8" x2="12.01" y2="8" />
    </svg>
  );
}

export function EthLogo({ className = "h-4 w-4 fill-current" }) {
  return (
    <svg
      className={className}
      viewBox="0 0 256 417"
      xmlns="http://www.w3.org/2000/svg"
    >
      <polygon
        fill="currentColor"
        opacity="0.9"
        points="128 0 126 9.5 126 285 128 288 256 212"
      />
      <polygon
        fill="currentColor"
        opacity="0.6"
        points="128 0 0 212 128 288 128 154"
      />
      <polygon
        fill="currentColor"
        opacity="0.85"
        points="128 312 126 314 126 412 128 417 256 237"
      />
      <polygon
        fill="currentColor"
        opacity="0.6"
        points="128 417 128 312 0 237"
      />
      <polygon
        fill="currentColor"
        opacity="0.3"
        points="128 288 256 212 128 154"
      />
      <polygon
        fill="currentColor"
        opacity="0.5"
        points="0 212 128 288 128 154"
      />
    </svg>
  )
}
