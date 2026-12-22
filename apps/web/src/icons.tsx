/**
 * Small inline SVG icons, drawn for this app. They inherit the current text
 * color and are decorative by default; buttons that use them carry the
 * accessible name.
 */

interface IconProps {
  /** Pixel size of the icon; defaults to 16. */
  size?: number;
}

function iconProps(size: number | undefined) {
  const dimension = size ?? 16;
  return {
    width: dimension,
    height: dimension,
    viewBox: "0 0 16 16",
    fill: "none",
    stroke: "currentColor",
    strokeWidth: 1.5,
    strokeLinecap: "round",
    strokeLinejoin: "round",
    "aria-hidden": true,
    focusable: false,
  } as const;
}

export function MenuIcon({ size }: IconProps = {}) {
  return (
    <svg {...iconProps(size)} aria-hidden="true">
      <path d="M2 4.5h12M2 8h12M2 11.5h12" />
    </svg>
  );
}

export function HomeIcon({ size }: IconProps = {}) {
  return (
    <svg {...iconProps(size)} aria-hidden="true">
      <path d="M2.5 7.5 8 3l5.5 4.5" />
      <path d="M4 6.5V13h8V6.5" />
    </svg>
  );
}

export function SunIcon({ size }: IconProps = {}) {
  return (
    <svg {...iconProps(size)} aria-hidden="true">
      <circle cx="8" cy="8" r="3.2" />
      <path d="M8 1.5v1.6M8 12.9v1.6M1.5 8h1.6M12.9 8h1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1" />
    </svg>
  );
}

export function MoonIcon({ size }: IconProps = {}) {
  return (
    <svg {...iconProps(size)} aria-hidden="true">
      <path d="M13.8 9.4A6.2 6.2 0 0 1 6.6 2.2a6.2 6.2 0 1 0 7.2 7.2Z" />
    </svg>
  );
}

export function MonitorIcon({ size }: IconProps = {}) {
  return (
    <svg {...iconProps(size)} aria-hidden="true">
      <rect x="2" y="3" width="12" height="8" rx="1" />
      <path d="M8 11v2.5M5.5 13.5h5" />
    </svg>
  );
}

export function ChevronRightIcon({ size }: IconProps = {}) {
  return (
    <svg {...iconProps(size)} aria-hidden="true">
      <path d="M6 3.5 10.5 8 6 12.5" />
    </svg>
  );
}

export function PlusIcon({ size }: IconProps = {}) {
  return (
    <svg {...iconProps(size)} aria-hidden="true">
      <path d="M8 3v10M3 8h10" />
    </svg>
  );
}

export function DragHandleIcon({ size }: IconProps = {}) {
  return (
    <svg {...iconProps(size)} aria-hidden="true">
      <path d="M5.5 4.5h5M5.5 8h5M5.5 11.5h5" />
    </svg>
  );
}

export function SearchIcon({ size }: IconProps = {}) {
  return (
    <svg {...iconProps(size)} aria-hidden="true">
      <circle cx="7" cy="7" r="4" />
      <path d="M10 10l3.5 3.5" />
    </svg>
  );
}

export function TrashIcon({ size }: IconProps = {}) {
  return (
    <svg {...iconProps(size)} aria-hidden="true">
      <path d="M2.5 4.5h11M6 4.5V3h4v1.5M4 4.5l.6 8.5h6.8l.6-8.5" />
      <path d="M6.7 7v3.5M9.3 7v3.5" />
    </svg>
  );
}
