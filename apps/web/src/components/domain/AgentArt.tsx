"use client";

import { useTheme } from "@/lib/theme";
import { avatarColors, avatarGlyph, glyphMarkup } from "@/lib/avatar";
import { cn } from "@/lib/cn";

/**
 * Generated editorial art (brief §6.3): flat tint composition with one
 * large glyph. Text never sits on the art in cards — headlines live on
 * solid tonal blocks beside it. Accepts the same hue system as avatars.
 */
export function AgentArt({
  seed,
  hue,
  className,
  glyphScale = 0.42,
  children,
}: {
  seed: string;
  hue?: number;
  className?: string;
  glyphScale?: number;
  children?: React.ReactNode;
}) {
  const { isDark } = useTheme();
  const h = hue ?? 220;
  const colors = avatarColors(h, isDark ? "dark" : "light");
  const glyph = avatarGlyph(seed);

  return (
    <div
      aria-hidden
      className={cn("relative flex items-center justify-center overflow-hidden", className)}
      style={{ background: colors.bg, color: colors.glyph }}
    >
      <svg
        viewBox="0 0 100 100"
        className="h-full w-full max-w-full"
        style={{ width: `${glyphScale * 100}%`, height: `${glyphScale * 100}%`, maxWidth: "55%", maxHeight: "55%" }}
        fill="currentColor"
        stroke="currentColor"
        dangerouslySetInnerHTML={{ __html: glyphMarkup(glyph) }}
      />
      {children}
    </div>
  );
}

/** Solid tonal block color pair for story headlines on tint. */
export function useStoryTone(hue: number): { bg: string; glyph: string } {
  const { isDark } = useTheme();
  return avatarColors(hue, isDark ? "dark" : "light");
}
