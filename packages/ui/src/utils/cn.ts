import { clsx, type ClassValue } from "clsx"
import { twMerge } from "tailwind-merge"

// Tailwind class merger — clsx for conditional joining + twMerge for de-duping
// conflicting utilities ("p-2" + "p-4" → "p-4"). Single source of truth for
// both apps and the shared UI primitives.
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs))
}
