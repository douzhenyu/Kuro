import { KuroApiError } from "../lib/api";

/**
 * Turns a Daemon error into one calm sentence for the Workbench. The Daemon's
 * machine-readable code is authoritative: a 409 conflict is explained instead of
 * being flattened into a generic failure.
 */
export function describeWorkbenchError(error: unknown): string {
  if (error instanceof KuroApiError) {
    switch (error.code) {
      case "unauthorized":
        return "缺少人类控制令牌（control token）：请在 Desktop 的开发代理或嵌入客户端中配置后再试。";
      case "mission_in_flight":
        return "Mission 正在运行中；请在 Worker 抽屉中插话，或等待当前 Leader Session 结束。";
      case "invalid_mission_state":
      case "invalid_mission_transition":
        return `Mission 状态不允许该操作：${error.message}`;
      case "unsupported_harness_capability":
        return error.message;
      case "worker_run_not_interruptible":
        return "该 Worker Run 已结束，无法再插话或暂停。";
      case "plan_not_found":
        return "当前没有等待审批的 Dispatch Plan。";
      case "integration_unavailable":
        return `Integration Branch 尚不可用：${error.message}`;
      case "primary_checkout_dirty":
        return "主仓库工作区有未提交改动；请保留分支或走 PR 交接。";
      case "primary_merge_conflict":
        return "合并到主分支发生冲突；请保留分支或走 PR 交接。";
      case "unsafe_external_path":
        return error.message;
      case "project_not_repository":
        return "该路径不是 Git 仓库，请选择本地仓库根目录。";
      case "project_path_conflict":
        return "该路径与 Kuro 的 Home Repo 或已登记 Project 冲突。";
      case "project_not_found":
        return "Project 不存在或已被移除。";
      case "mission_not_found":
        return "Mission 不存在或已被移除。";
      case "unknown_agent":
      case "unknown_squad":
        return "绑定的 Agent 或 Squad 已不存在，请重新选择。";
      default:
        return `${error.code}：${error.message}`;
    }
  }
  return error instanceof Error ? error.message : String(error);
}
