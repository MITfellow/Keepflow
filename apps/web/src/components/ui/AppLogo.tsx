import Image from "next/image";
import { cn } from "@/lib/cn";

/**
 * Application logo (owner-supplied, decision D-F10). Tiled by default:
 * the mark's white strokes vanish on white, so it sits on a deep
 * charcoal app-icon tile. `plain` renders the transparent mark directly
 * (owner direction 2026-12-08 for loading screens: no black box) with a
 * soft shadow in light mode to keep the white strokes legible.
 */
export function AppLogo({
  size = 28,
  className,
  plain,
}: {
  size?: number;
  className?: string;
  plain?: boolean;
}) {
  if (plain) {
    return (
      <Image
        src="/logo.png"
        alt=""
        width={512}
        height={464}
        className={cn("object-contain logo-plain-shadow", className)}
        style={{ width: size, height: size }}
      />
    );
  }
  const radius = Math.round(size * 0.2237);
  return (
    <span
      aria-hidden
      className={cn("inline-flex shrink-0 items-center justify-center", className)}
      style={{
        width: size,
        height: size,
        borderRadius: radius,
        background: "var(--logo-tile)",
        boxShadow: "inset 0 0.5px 0 rgba(255,255,255,0.18)",
      }}
    >
      <Image
        src="/logo.png"
        alt=""
        width={512}
        height={464}
        className="object-contain"
        style={{ width: size * 0.78, height: size * 0.78 }}
      />
    </span>
  );
}
