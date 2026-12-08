import Image from "next/image";
import { cn } from "@/lib/cn";

/**
 * Application logo (owner-supplied, decision D-F10). The mark's white
 * strokes vanish on white surfaces, so it always sits on a deep
 * charcoal app-icon tile — theme-independent, like a real app icon.
 */
export function AppLogo({
  size = 28,
  className,
}: {
  size?: number;
  className?: string;
}) {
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
