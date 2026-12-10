import type { ReactNode } from 'react';

/** Stroke icons copied from design/mobile-v2 (24-unit grid, 1.8 stroke, round caps). */
function Base({ size = 26, color = 'currentColor', children }: { size?: number; color?: string; children: ReactNode }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={1.8} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {children}
    </svg>
  );
}

export function TodayIcon({ color, size }: { color?: string; size?: number }) {
  return (
    <Base color={color} size={size}>
      <rect x={3} y={5} width={18} height={16} rx={3} />
      <path d="M3 10h18M8 3v4M16 3v4" />
    </Base>
  );
}

export function ProjectsIcon({ color, size }: { color?: string; size?: number }) {
  return (
    <Base color={color} size={size}>
      <rect x={3} y={9} width={6} height={6} rx={2} />
      <rect x={15} y={4} width={6} height={6} rx={2} />
      <rect x={15} y={14} width={6} height={6} rx={2} />
      <path d="M9 12h3M12 12V7h3M12 12v5h3" />
    </Base>
  );
}

/** 资料: a stack of pages. */
export function LibraryIcon({ color, size }: { color?: string; size?: number }) {
  return (
    <Base color={color} size={size}>
      <path d="M5 4h10a2 2 0 0 1 2 2v14H7a2 2 0 0 1-2-2z" />
      <path d="M17 8h2v10a2 2 0 0 1-2 2M9 9h4M9 13h4" />
    </Base>
  );
}

export function ClaudeIcon({ color, size }: { color?: string; size?: number }) {
  return (
    <Base color={color} size={size}>
      <path d="M4 6a2 2 0 0 1 2-2h12a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H9l-5 4z" />
    </Base>
  );
}

/** Send button arrow (Claude.dc.html): 20px, 2.2 stroke, white. */
export function ArrowUpIcon({ color = '#FFFFFF', size = 20 }: { color?: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 19V5M5 12l7-7 7 7" />
    </svg>
  );
}

export function PlusIcon({ color = '#FFFFFF', size = 28 }: { color?: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2.2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 5v14M5 12h14" />
    </svg>
  );
}

export function ChevronDownIcon({ color = 'currentColor', size = 18 }: { color?: string; size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke={color} strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M6 9l6 6 6-6" />
    </svg>
  );
}
