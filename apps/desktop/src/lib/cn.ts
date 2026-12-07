import { clsx, type ClassValue } from "clsx";
import { twMerge } from "tailwind-merge";

/** The one class-name composition helper every Workbench view uses. */
export function cn(...inputs: ClassValue[]): string {
  return twMerge(clsx(inputs));
}
