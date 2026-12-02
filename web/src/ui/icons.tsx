// Small line icons, 24px grid, drawn with currentColor.
import type { JSX } from 'preact';

const S = (props: { d: string; size?: number; fill?: boolean } & JSX.SVGAttributes<SVGSVGElement>) => {
  const { d, size = 20, fill, ...rest } = props;
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill={fill ? 'currentColor' : 'none'} stroke={fill ? 'none' : 'currentColor'}
      stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" {...rest}>
      <path d={d} />
    </svg>
  );
};

export const IconMountain = (p: { size?: number }) => <S {...p} d="M3 20 L10 8 L14 14 L16.5 10.5 L21 20 Z" />;
export const IconPeople = (p: { size?: number }) => (
  <S {...p} d="M9 11a3.5 3.5 0 1 0 0-7 3.5 3.5 0 0 0 0 7Z M2.5 20c.6-3.4 3.2-5.5 6.5-5.5s5.9 2.1 6.5 5.5 M16 4.3a3.5 3.5 0 0 1 0 6.4 M18 14.8c2 .8 3.2 2.6 3.5 5.2" />
);
export const IconClose = (p: { size?: number }) => <S {...p} d="M6 6l12 12M18 6L6 18" />;
export const IconFollow = (p: { size?: number }) => <S {...p} d="M12 2v3M12 19v3M2 12h3M19 12h3M12 17a5 5 0 1 0 0-10 5 5 0 0 0 0 10Z M12 13.5a1.5 1.5 0 1 0 0-3 1.5 1.5 0 0 0 0 3Z" />;
export const IconCompass = (p: { size?: number; bearing?: number }) => (
  <svg width={p.size ?? 20} height={p.size ?? 20} viewBox="0 0 24 24" aria-hidden="true" style={{ transform: `rotate(${-(p.bearing ?? 0)}deg)` }}>
    <path d="M12 2.5 L15.5 12 H8.5 Z" fill="#e5484d" />
    <path d="M12 21.5 L8.5 12 H15.5 Z" fill="currentColor" opacity=".45" />
  </svg>
);
export const IconBattery = (p: { pct: number; size?: number }) => {
  const w = Math.max(1, Math.round((Math.min(100, Math.max(0, p.pct)) / 100) * 13));
  const low = p.pct <= 20;
  return (
    <svg width={p.size ?? 18} height={(p.size ?? 18) * 0.6} viewBox="0 0 20 12" aria-hidden="true">
      <rect x="0.75" y="0.75" width="16.5" height="10.5" rx="2.6" fill="none" stroke="currentColor" stroke-opacity=".45" stroke-width="1.5" />
      <rect x="18.3" y="4" width="1.4" height="4" rx=".6" fill="currentColor" opacity=".45" />
      <rect x="2.5" y="2.5" width={w} height="7" rx="1.3" fill={low ? '#e5484d' : 'currentColor'} />
    </svg>
  );
};
