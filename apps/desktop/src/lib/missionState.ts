import type { LaunchTeamMember, MissionV2Record, MissionV2State } from "@kuro/core";

/**
 * Pure view logic for the Brain v2 Desktop: no React, no I/O, so the state
 * rules can be tested without a browser (see `test/brainV2Desktop.test.ts`).
 */
export const MISSION_STATE_LABEL: Record<MissionV2State, string> = {
  running: "执行中",
  waiting: "待你处理",
  done: "已完成",
  failed: "已失败",
  interrupted: "已中断",
};

const STATE_DOT: Record<MissionV2State, string> = {
  running: "bg-[#3B82F6]",
  waiting: "bg-[#F59E0B]",
  done: "bg-[#10B981]",
  failed: "bg-[#EF4444]",
  interrupted: "bg-[#A1A1A6]",
};

export function stateDotClass(state: MissionV2State): string {
  return STATE_DOT[state];
}

/** The delivery boundary: a finished branch waiting for the human's decision. */
export function canAccept(mission: Pick<MissionV2Record, "state" | "waitingReason">): boolean {
  return mission.state === "waiting" && mission.waitingReason === "acceptance";
}

/** The Leader asked a question: the Mission is parked until the human answers. */
export function awaitsHumanInput(mission: Pick<MissionV2Record, "state" | "waitingReason">): boolean {
  return mission.state === "waiting" && mission.waitingReason === "input";
}

export function replaceMember(
  members: readonly LaunchTeamMember[],
  index: number,
  patch: Partial<LaunchTeamMember>,
): LaunchTeamMember[] {
  return members.map((member, position) => (position === index ? { ...member, ...patch } : member));
}

export function removeMember(members: readonly LaunchTeamMember[], index: number): LaunchTeamMember[] {
  return members.filter((_, position) => position !== index);
}

/** A new specialist defaults to read-only: write access is always explicit. */
export function addMember(members: readonly LaunchTeamMember[]): LaunchTeamMember[] {
  return [...members, {
    name: `member-${members.length + 1}`, role: "Specialist", harness: "claude", skills: [], permissionMode: "read-only",
  }];
}

/** One acceptance criterion per non-empty line (the Daemon caps the list). */
export function criteriaFromText(text: string): string[] {
  return text.split("\n").map((line) => line.trim()).filter((line) => line.length > 0).slice(0, 100);
}

export function textFromCriteria(criteria: readonly string[]): string {
  return criteria.join("\n");
}

/** A one-line idea preview for the sidebar. */
export function preview(text: string, max = 44): string {
  const flat = text.replace(/\s+/g, " ").trim();
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`;
}
