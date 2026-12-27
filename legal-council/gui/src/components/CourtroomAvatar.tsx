import { Gavel, Scale, Shield, User, Microscope, Mic, HelpCircle } from 'lucide-react';
import type { LucideIcon } from 'lucide-react';
import { useId } from 'react';
import type { RoleKind } from '@/lib/api-types';

/**
 * Role-distinct illustrated avatar for a courtroom seat. Pure SVG, no assets, never animated.
 * Role is conveyed by colour, by a small icon badge and by the figure's attire, so it does not
 * rely on colour alone. The accessible name comes from `label`.
 */
type AvatarKind = RoleKind | 'unknown';

interface KindStyle {
  color: string;
  Icon: LucideIcon;
}

const KIND_STYLE: Record<AvatarKind, KindStyle> = {
  judge: { color: '#f59e0b', Icon: Gavel },
  party_counsel: { color: '#818cf8', Icon: Scale },
  prosecutor: { color: '#ef4444', Icon: Shield },
  party: { color: '#22c55e', Icon: User },
  expert: { color: '#06b6d4', Icon: Microscope },
  witness: { color: '#c084fc', Icon: Mic },
  unknown: { color: '#94a3b8', Icon: HelpCircle },
};

export function avatarColor(kind: AvatarKind): string {
  return (KIND_STYLE[kind] ?? KIND_STYLE.unknown).color;
}

/** The SVG body: all paths, circles, rects for one avatar kind. */
function AvatarBody({ kind, color, clipId }: { kind: AvatarKind; color: string; clipId: string }) {
  return (
    <>
      {/* Background disc */}
      <circle cx="32" cy="32" r="29" fill={color} fillOpacity="0.14" />
      <g clipPath={`url(#${clipId})`}>
        {/* Shoulders (robe / jacket) */}
        <path
          d="M6 66 C6 50 18 44 32 44 C46 44 58 50 58 66 Z"
          fill={kind === 'judge' ? '#1f2937' : color}
          fillOpacity={kind === 'judge' ? 1 : 0.85}
        />
        {kind === 'judge' && (
          <>
            {/* Robe trim */}
            <path d="M32 44 L24 66 M32 44 L40 66" stroke={color} strokeWidth="2.5" fill="none" />
            {/* White jabot */}
            <path d="M28 44 L32 54 L36 44 Z" fill="#f8fafc" />
          </>
        )}
        {kind === 'party_counsel' && (
          <>
            {/* Lawyer's bands */}
            <rect x="29" y="44" width="2.6" height="9" rx="0.6" fill="#f8fafc" />
            <rect x="32.4" y="44" width="2.6" height="9" rx="0.6" fill="#f8fafc" />
          </>
        )}
        {kind === 'prosecutor' && (
          <path d="M32 44 L27 66 L37 66 Z" fill="#f8fafc" fillOpacity="0.9" />
        )}

        {/* Neck and head */}
        <rect x="28" y="36" width="8" height="10" rx="3" fill="#e2c9a8" />
        <circle cx="32" cy="27" r="11" fill="#f0d9b8" />

        {/* Hair / headwear */}
        {kind === 'judge' ? (
          <path
            d="M20.5 27 C20 14 27 10 32 10 C37 10 44 14 43.5 27 C41 20 37 18 32 18 C27 18 23 20 20.5 27 Z"
            fill="#e5e7eb"
          />
        ) : (
          <path
            d="M21 26 C21 15 27 12 32 12 38 12 43 16 43 26 C40 20 36 19 32 19 28 19 24 20 21 26 Z"
            fill="#3f3a34"
          />
        )}
      </g>
    </>
  );
}

interface CourtroomAvatarProps {
  kind: AvatarKind;
  /** Accessible name. Omit when the surrounding text already names the seat: the SVG is then decorative. */
  label?: string;
  /** Diameter in pixels. */
  size?: number;
  /** Draws a ring: the seat of the latest recorded speaker. */
  active?: boolean;
}

export default function CourtroomAvatar({
  kind,
  label,
  size = 64,
  active = false,
}: CourtroomAvatarProps) {
  const { color, Icon } = KIND_STYLE[kind] ?? KIND_STYLE.unknown;
  const clipId = useId();

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 64 64"
      role={label ? 'img' : undefined}
      aria-label={label}
      aria-hidden={label ? undefined : true}
      className="shrink-0 select-none"
    >
      <clipPath id={clipId}>
        <circle cx="32" cy="32" r="29" />
      </clipPath>

      <AvatarBody kind={kind} color={color} clipId={clipId} />

      {/* Role badge */}
      <circle cx="49" cy="49" r="11" fill="#1a1d27" stroke={color} strokeWidth="1.8" />
      <Icon
        x={42}
        y={42}
        width={14}
        height={14}
        color={color}
        strokeWidth={2.2}
        aria-hidden="true"
      />

      {/* Latest-speaker ring */}
      {active && <circle cx="32" cy="32" r="30.5" fill="none" stroke={color} strokeWidth="2.5" />}
    </svg>
  );
}
