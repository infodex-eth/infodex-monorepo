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
