/** One icon set for the whole app: 24 px grid, 1.8 px round strokes, drawn from plain shapes. */
import type { JSX } from 'preact';

type Shape = JSX.Element;

const P = (d: string): Shape => <path d={d} />;

const ICONS = {
  file: [P('M6 3h8l4 4v14H6z'), P('M14 3v4h4')],
  folder: [P('M3 6h6l2 3h10v10H3z')],
  'folder-open': [P('M3 19V6h6l2 3h9v3'), P('M3 19l3-7h16l-3 7z')],
  search: [<circle cx="11" cy="11" r="6" />, P('M16 16l5 5')],
  changes: [P('M12 4v8M8 8h8'), P('M8 18h8')],
  chat: [P('M4 5h16v11H10l-5 4v-4H4z')],
  code: [P('M9 7l-5 5 5 5'), P('M15 7l5 5-5 5')],
  eye: [P('M2 12s4-7 10-7 10 7 10 7-4 7-10 7-10-7-10-7z'), <circle cx="12" cy="12" r="3" />],
  play: [P('M7 4l13 8-13 8z')],
  send: [P('M12 20V5'), P('M5 12l7-7 7 7')],
  stop: [<rect x="6" y="6" width="12" height="12" rx="2" />],
  settings: [P('M4 7h10M18 7h2'), <circle cx="16" cy="7" r="2" />, P('M4 17h2M10 17h10'), <circle cx="8" cy="17" r="2" />],
  plus: [P('M12 5v14M5 12h14')],
  close: [P('M6 6l12 12M18 6L6 18')],
  'chevron-right': [P('M9 5l7 7-7 7')],
  'chevron-down': [P('M5 9l7 7 7-7')],
  'chevron-left': [P('M15 5l-7 7 7 7')],
  check: [P('M5 12l5 5 9-10')],
  warn: [P('M12 4l9 16H3z'), P('M12 10v4'), P('M12 17v.5')],
  info: [<circle cx="12" cy="12" r="9" />, P('M12 11v6'), P('M12 7v.5')],
  trash: [P('M5 7h14'), P('M9 7V4h6v3'), P('M7 7l1 13h8l1-13')],
  pencil: [P('M4 20l1-5L16 4l4 4L9 19z'), P('M14 6l4 4')],
  copy: [<rect x="8" y="8" width="12" height="12" rx="2" />, P('M16 8V5a1 1 0 0 0-1-1H5a1 1 0 0 0-1 1v10a1 1 0 0 0 1 1h3')],
  download: [P('M12 4v11'), P('M7 11l5 5 5-5'), P('M5 20h14')],
  upload: [P('M12 16V5'), P('M7 9l5-5 5 5'), P('M5 20h14')],
  branch: [<circle cx="7" cy="6" r="2" />, <circle cx="7" cy="18" r="2" />, <circle cx="17" cy="9" r="2" />, P('M7 8v8'), P('M17 11c0 4-10 2-10 5')],
  key: [<circle cx="8" cy="12" r="4" />, P('M12 12h9'), P('M17 12v3'), P('M20 12v2')],
  chip: [<rect x="7" y="7" width="10" height="10" rx="2" />, P('M10 3v4M14 3v4M10 17v4M14 17v4M3 10h4M3 14h4M17 10h4M17 14h4')],
  bolt: [P('M13 3L5 14h6l-1 7 8-11h-6z')],
  refresh: [P('M20 12a8 8 0 1 1-2.3-5.6'), P('M20 4v5h-5')],
  undo: [P('M8 5L3 10l5 5'), P('M3 10h11a6 6 0 0 1 0 12h-3')],
  menu: [P('M4 7h16M4 12h16M4 17h16')],
  more: [<circle cx="5" cy="12" r="1.2" />, <circle cx="12" cy="12" r="1.2" />, <circle cx="19" cy="12" r="1.2" />],
  terminal: [<rect x="3" y="5" width="18" height="14" rx="2" />, P('M7 10l3 2-3 2'), P('M12 15h5')],
  pin: [P('M9 4h6l-1 6 3 3H7l3-3z'), P('M12 13v7')],
  sun: [<circle cx="12" cy="12" r="4" />, P('M12 2v2M12 20v2M2 12h2M20 12h2M5 5l1.5 1.5M17.5 17.5L19 19M5 19l1.5-1.5M17.5 6.5L19 5')],
  moon: [P('M20 14A8 8 0 1 1 10 4a6.5 6.5 0 0 0 10 10z')],
  external: [P('M14 4h6v6'), P('M20 4l-9 9'), P('M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5')],
  clock: [<circle cx="12" cy="12" r="9" />, P('M12 7v5l3 2')],
  list: [P('M9 6h11M9 12h11M9 18h11'), P('M4 6h.5M4 12h.5M4 18h.5')],
  layers: [P('M12 3l9 5-9 5-9-5z'), P('M3 13l9 5 9-5')],
  globe: [<circle cx="12" cy="12" r="9" />, P('M3 12h18'), P('M12 3c3 3 3 15 0 18c-3-3-3-15 0-18z')],
  lock: [<rect x="5" y="11" width="14" height="10" rx="2" />, P('M8 11V8a4 4 0 0 1 8 0v3')],
  split: [<rect x="3" y="5" width="18" height="14" rx="2" />, P('M12 5v14')],
  sidebar: [<rect x="3" y="5" width="18" height="14" rx="2" />, P('M9 5v14')],
  at: [<circle cx="12" cy="12" r="4" />, P('M16 12v2a2.5 2.5 0 0 0 5 0v-2a9 9 0 1 0-4 7.5')],
  history: [P('M4 12a8 8 0 1 0 2.5-5.8'), P('M4 4v5h5'), P('M12 8v4l3 2')],
  compress: [P('M4 9h5V4'), P('M20 15h-5v5'), P('M9 9L4 4'), P('M15 15l5 5')],
  phone: [<rect x="7" y="3" width="10" height="18" rx="2" />, P('M11 18h2')],
  heart: [P('M12 20s-7-4.5-7-10a4 4 0 0 1 7-2.5A4 4 0 0 1 19 10c0 5.5-7 10-7 10z')],
} satisfies Record<string, Shape[]>;

export type IconName = keyof typeof ICONS;

export function Icon({ name, size = 18, class: cls }: { name: IconName; size?: number; class?: string }) {
  return (
    <svg
      class={cls}
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.8"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      {ICONS[name]}
    </svg>
  );
}
