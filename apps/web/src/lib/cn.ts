import { clsx, type ClassValue } from "clsx";

/** Tiny class joiner (no tailwind-merge: token-driven classes never conflict by design). */
export function cn(...inputs: ClassValue[]): string {
  return clsx(inputs);
}
