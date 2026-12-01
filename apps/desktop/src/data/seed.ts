import type { HarnessId, HarnessInfo } from "@kuro/core";

/**
 * Display metadata for the four Harnesses Kuro negotiates with (ADR-0008). The
 * Home Repo, the Evolution Timeline, and the Workbench all read LIVE Daemon
 * state; only this static product metadata lives in the Desktop app.
 */

export const HARNESSES: Record<HarnessId, HarnessInfo> = {
  claude: {
    id: "claude",
    name: "Claude Code",
    shortName: "Claude",
    version: "2.1.332",
    protocol: "ACP",
    accentHex: "#C96442",
    bgTintClass: "bg-[#FDF4F0] border-[#F3D5C8]",
    textClass: "text-[#B5502E]",
    dotClass: "bg-[#C96442]",
    tagline: "架构推理与长链重构主力",
  },
  codex: {
    id: "codex",
    name: "Codex",
    shortName: "Codex",
    version: "0.172.0",
    protocol: "ACP",
    accentHex: "#0F8A65",
    bgTintClass: "bg-[#EEF9F5] border-[#C4EBD9]",
    textClass: "text-[#0B7152]",
    dotClass: "bg-[#0F8A65]",
    tagline: "精准代码实现与交叉 Review",
  },
  opencode: {
    id: "opencode",
    name: "OpenCode",
    shortName: "OpenCode",
    version: "1.19.5",
    protocol: "ACP",
    accentHex: "#4A5BD4",
    bgTintClass: "bg-[#F1F3FD] border-[#D3DAFB]",
    textClass: "text-[#3C4BB8]",
    dotClass: "bg-[#4A5BD4]",
    tagline: "多模型路由与灵活终端执行",
  },
  pi: {
    id: "pi",
    name: "Pi",
    shortName: "Pi",
    version: "1.7.0",
    protocol: "CLI",
    accentHex: "#8B5E34",
    bgTintClass: "bg-[#FAF5EE] border-[#EADBC8]",
    textClass: "text-[#7A5028]",
    dotClass: "bg-[#8B5E34]",
    tagline: "极简 4 工具内核与透明控制",
  },
};
