"use client";

import {
  ArrowLeft,
  Check,
  Compass,
  Heart,
  ListChecks,
  MagnifyingGlass,
  Play,
  Robot,
  Square,
  UsersThree,
  Warning,
  WarningCircle,
  Wrench,
  X,
  type IconProps,
} from "phosphor-react";

/**
 * Phosphor via a client boundary (brief §6.1: one icon family, regular
 * rest / fill active). Server components import this wrapper instead of
 * phosphor-react directly — phosphor calls createContext at module
 * scope, which does not exist in the RSC React build.
 */
const ICONS = {
  "arrow-left": ArrowLeft,
  check: Check,
  compass: Compass,
  heart: Heart,
  "list-checks": ListChecks,
  "magnifying-glass": MagnifyingGlass,
  play: Play,
  robot: Robot,
  square: Square,
  "users-three": UsersThree,
  warning: Warning,
  "warning-circle": WarningCircle,
  wrench: Wrench,
  x: X,
} as const;

export type IconName = keyof typeof ICONS;

export function Icon({
  name,
  size = 20,
  weight = "regular",
  className,
}: {
  name: IconName;
  size?: number;
  weight?: IconProps["weight"];
  className?: string;
}) {
  const Cmp = ICONS[name];
  return <Cmp size={size} weight={weight} className={className} aria-hidden />;
}
