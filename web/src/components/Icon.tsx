import { useInk } from '../lib/appearance';
import React from 'react';

const paths = {
code:'m8 6-6 6 6 6m8-12 6 6-6 6M14 4l-4 16',
doc:'M5 3h9l5 5v13H5zM14 3v6h5M9 13h6m-6 4h4',
board:'M3 4h18v16H3z M8 8v7m4-7v4m4-4v9',
folder:'M3 6a2 2 0 0 1 2-2h5l3 3h6a2 2 0 0 1 2 2v9a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z',
down:'M6 9l6 6 6-6',right:'M9 6l6 6-6 6',close:'m6 6 12 12M6 18 18 6',
chat:'M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-8l-6 4v-4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2ZM8 9h8m-8 4h5',
plus:'M5 12h14M12 5v14',run:'M6 4v16l14-8z',lock:'M5 10h14v11H5zM8 10V7a4 4 0 0 1 8 0v3M12 15v2',
git:'M6 8a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm0 14a3 3 0 1 0 0-6 3 3 0 0 0 0 6ZM6 8v8m12-6a3 3 0 1 0 0-6 3 3 0 0 0 0 6Zm0 0q0 8-9 9',
cloud:'M7 18H6a4 4 0 1 1 .2-8 6 6 0 0 1 11.6-1 4.5 4.5 0 1 1 .7 9H17m-9-3 3 3 5-6',
sync:'M3 4v6h6m12 10v-6h-6M4 10a8 8 0 0 1 14-4l2 2M4 16l2 2a8 8 0 0 0 14-4',
console:'m4 6 6 6-6 6m8 0h8',send:'m3 3 19 9-19 9 3-9-3-9zm3 9h16',
panel:'M3 4h18v16H3zM9 4v16',expand:'M4 9V4h5m6 0h5v5m0 6v5h-5m-6 0H4v-5',
dots:'M5 12h.1m6.9 0h.1m6.9 0h.1',clock:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 7v5l3 2',ok:'M4 12l5 5 11-11',up:'m6 15 6-6 6 6',
info:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0ZM12 11v5m0-9v.4',
people:'M13 8a4 4 0 1 1-8 0 4 4 0 0 1 8 0ZM2 20v-1a5 5 0 0 1 5-5h4a5 5 0 0 1 5 5v1m1-15a3 3 0 0 1 0 6m2 4q3 1 3 5',
settings:'M3 7h5m4 0h9M3 17h10m4 0h4M8 4h4v6H8zM13 14h4v6h-4z',
server:'M3 4h18v6H3zM3 14h18v6H3zM7 7h1m-1 10h1',screen:'M3 4h18v13H3zM8 21h8m-4-4v4',stack:'m12 3 10 5-10 5L2 8zM2 13l10 5 10-5M2 17l10 5 10-5',
warn:'M12 3 2 21h20ZM12 9v5m0 3v.3', grid:'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
minus:'M5 12h14',globe:'M21 12a9 9 0 1 1-18 0 9 9 0 0 1 18 0M3 12h18M12 3c-5 5-5 13 0 18 5-5 5-13 0-18',
table:'M3 4h18v16H3zM3 9h18M3 14h18M9 9v11',
  exit: 'M10 4H4v16h6m4-13 5 5-5 5m-6-5h11',
  hidden: 'M3 3l18 18M9.5 5.4A11 11 0 0 1 12 5c6.6 0 10 7 10 7a20 20 0 0 1-3.2 4.2M6.3 6.3A18 18 0 0 0 2 12s3.4 7 10 7c1.9 0 3.6-.6 5-1.4M10 10a3 3 0 0 0 4 4',
  refresh: 'M20 11a8 8 0 1 0-2 6M20 4v7h-7',
} as const;
export type Glyph = keyof typeof paths;

export function Icon({ name, size = 17 }: { name: Glyph; size?: number }) {
  return <svg aria-hidden="true" width={size} height={size} viewBox="0 0 24 24"
    fill={name === 'run' ? 'currentColor' : 'none'} stroke="currentColor"
    strokeWidth={name === 'dots' ? 4 : 1.75} strokeLinecap="round" strokeLinejoin="round">
    <path d={paths[name]} />
  </svg>;
}

export function Mark() {
  const id=React.useId().replace(/:/g,'');
  if (useInk()) return <svg className="wb-mark" aria-hidden="true" width="36" height="36" viewBox="0 0 40 40">
    <defs>
      <linearGradient id={id} x1=".08" y1=".1" x2=".86" y2=".97">
        <stop stopColor="#8d77ff"/><stop offset=".37" stopColor="#ff6bfb"/>
        <stop offset=".68" stopColor="#ff709c"/><stop offset="1" stopColor="#ffbe73"/>
      </linearGradient>
    </defs>
    <g fill={'url(#'+id+')'}>
      <path d="M37 16C32 3 15 2 10 13c-2 4-1 8 2 11C4 21 1 14 8 7 18-3 35 2 37 16Z"/>
      <path d="M3 24c5 13 22 14 27 3 2-4 1-8-2-11 8 3 11 10 4 17C22 43 5 38 3 24Z"/>
      <path d="M3 15c-3 14 13 22 21 10 3-5 1-9-1-10 1 8-12 17-20 0ZM37 25C40 11 24 3 16 15c-3 5-1 9 1 10-1-8 12-17 20 0Z"/>
    </g>
  </svg>;
  return <svg aria-hidden="true" className="wb-mark" width="34" height="34" viewBox="0 0 36 36">
    <defs>
      <linearGradient id={id} x1="0" y1="0" x2=".85" y2="1">
        <stop stopColor="#7fffff"/><stop offset=".45" stopColor="#79a6ff"/>
        <stop offset=".7" stopColor="#a880ff"/><stop offset="1" stopColor="#ff92e7"/>
      </linearGradient>
    </defs>
    <g stroke={'url(#'+id+')'} strokeWidth="2.35" fill="none" strokeLinejoin="round">
      <path d="M18 2 33 10.5 18 19 3 10.5zM3 18l15 8.5 15-8.5M3 25.5 18 34l15-8.5"/>
    </g>
    <path fill="#bafaff" d="m18 6 1.1 3.2 3.5 1.3-3.5 1.1-1.1 3.3-1.1-3.3-3.5-1.1 3.5-1.3Z"/>
  </svg>;
}

// 使用原生 details 和按钮支持键盘导航。
export function Menu({ label, children, compact = false, selected = false }: {
  label: string; children: React.ReactNode; compact?: boolean; selected?: boolean;
}) {
  const ref = React.useRef<HTMLDetailsElement>(null);
  React.useEffect(() => {
    function outside(e: Event) {
      const el = ref.current;
      if (el?.open && !el.contains(e.target as Node)) el.open = false;
    }
    document.addEventListener('pointerdown', outside);
    document.addEventListener('focusin', outside);
    return () => {
      document.removeEventListener('pointerdown', outside);
      document.removeEventListener('focusin', outside);
    };
  }, []);
  return <details ref={ref} className={'wb-menu' + (selected ? ' selected' : '')}
    onKeyDown={e => {
      if (e.key === 'Escape' && ref.current?.open) {
        e.preventDefault();
        e.stopPropagation();
        ref.current.open = false;
        ref.current.querySelector('summary')?.focus();
      }
    }}>
    <summary title={label} aria-label={label}>{compact ? <Icon name="dots" /> : <>{label}<Icon name="down" size={14}/></>}</summary>
    <div className="wb-options" onClick={() => { if (ref.current) ref.current.open = false; }}>
      {children}
    </div>
  </details>;
}
