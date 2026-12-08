"use client";

import { useEffect, useState } from "react";
import { avatarColors, avatarGlyph, avatarHue, glyphMarkup } from "@/lib/avatar";
import { cn } from "@/lib/cn";

export interface AgentAvatarProps {
  agentId: string;
  size?: 28 | 40 | 64 | 88 | 118 | 160;
  className?: string;
  "aria-hidden"?: boolean;
}

/**
 * Deterministic squircle avatar (brief §6.2). Colors resolve from the
 * current theme via CSS variables on the tint classes — the OKLCH math
 * lives in lib/avatar, expressed here as inline custom properties.
 */
export function AgentAvatar({
  agentId,
  size = 40,
  className,
}: AgentAvatarProps) {
  const hue = avatarHue(agentId);
  const glyph = avatarGlyph(agentId);
  const [isDark, setIsDark] = useState(false);

  useEffect(() => {
    const update = () =>
      setIsDark(document.documentElement.classList.contains("dark"));
    update();
    const observer = new MutationObserver(update);
    observer.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["class"],
    });
    return () => observer.disconnect();
  }, []);

  const colors = avatarColors(hue, isDark ? "dark" : "light");
  const radius = Math.round(size * 0.2237);

  return (
    <span
      aria-hidden
      className={cn(
        "relative inline-flex shrink-0 items-center justify-center overflow-hidden",
        className,
      )}
      style={{
        width: size,
        height: size,
        borderRadius: radius,
        background: colors.bg,
        color: colors.glyph,
        boxShadow: "inset 0 0.5px 0 rgba(255,255,255,0.35)",
      }}
    >
      <svg
        viewBox="0 0 100 100"
        width={size * 0.62}
        height={size * 0.62}
        fill="currentColor"
        stroke="currentColor"
        // Glyph markup is generated from our own curated set — never user input.
        dangerouslySetInnerHTML={{ __html: glyphMarkup(glyph) }}
      />
    </span>
  );
}
