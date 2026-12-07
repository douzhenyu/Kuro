import type { DeliveryStrategy, DiffFileEntry } from "@kuro/core";
import { GitMerge, GitPullRequest, Upload } from "lucide-react";

/** Shared constants for the Inspector's two tabs. */
export const STATUS_BADGE: Record<
  DiffFileEntry["status"],
  { letter: string; className: string }
> = {
  added: { letter: "A", className: "bg-[#EAF6EE] text-[#2E7D4F]" },
  modified: { letter: "M", className: "bg-[#FFF3E2] text-[#B45309]" },
  deleted: { letter: "D", className: "bg-[#FDEEEE] text-[#B91C1C]" },
  renamed: { letter: "R", className: "bg-[#EEEAFB] text-[#5A4FCF]" },
  untracked: { letter: "?", className: "bg-[#F0F0F2] text-[#6F6F76]" },
};

export const DELIVERY: {
  strategy: DeliveryStrategy;
  label: string;
  icon: typeof GitMerge;
}[] = [
  { strategy: "merge", label: "Merge", icon: GitMerge },
  { strategy: "keep_branch", label: "Keep branch", icon: Upload },
  { strategy: "pr_handoff", label: "PR handoff", icon: GitPullRequest },
];
