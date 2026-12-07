import type {
  AssistantTextPayload,
  CheckpointTimelinePayload,
  PermissionTimelinePayload,
  SubtaskTimelinePayload,
  SystemNotePayload,
  TimelineItemRecord,
  ToolCallPayload,
  UserMessagePayload,
} from "@kuro/core";
import { Bot } from "lucide-react";
import { MarkdownText } from "./MarkdownText";
import { CheckpointCard } from "./timeline/CheckpointCard";
import { PermissionCard } from "./timeline/PermissionCard";
import { SubtaskCard } from "./timeline/SubtaskCard";
import { SystemNoteCard } from "./timeline/SystemNoteCard";
import { ToolCallCard } from "./timeline/ToolCallCard";
import { Card, Label } from "./timeline/parts";

/**
 * Renders all 7 `TimelineItemKind` cards (`control-plane.md` §3.3).
 *
 * Every timeline element is a structured `TimelineItem`, not HTML: the Daemon
 * decides what happened, this decides how it looks. Approval, Checkpoint
 * restore, and sub-task cancel are the only three affordances that reach the
 * Daemon.
 */
export interface TimelineItemCardProps {
  item: TimelineItemRecord;
  onDecidePermission(
    requestId: string,
    decision: "allow" | "deny",
    note?: string,
  ): void | Promise<void>;
  onRestoreCheckpoint(checkpointId: string): void | Promise<void>;
  onCancelSubtask?(subtaskId: string): void | Promise<void>;
  /** True only for an active, non-running worktree Thread. */
  canRestoreCheckpoint: boolean;
  /** Why restore is unavailable, shown as the disabled button's tooltip. */
  restoreBlockedReason: string | null;
}

function AssistantTextCard({ payload }: { payload: AssistantTextPayload }) {
  return (
    <Card>
      <Label>
        <Bot size={11} /> {payload.harnessId}
        {payload.model ? ` · ${payload.model}` : ""}
        {payload.streaming && (
          <span className="ml-1 inline-flex items-center gap-1 text-[#2E9E5B]">
            <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#2E9E5B]" />
            streaming
          </span>
        )}
      </Label>
      <div className="text-[12.5px] text-[#242428]">
        <MarkdownText text={payload.text} cursor={payload.streaming} />
      </div>
    </Card>
  );
}

export function TimelineItemCard(props: TimelineItemCardProps) {
  const { item } = props;
  switch (item.kind) {
    case "user_message":
      return (
        <Card className="ml-auto max-w-[85%] border-[#E1E1E5] bg-[#F6F6F8]">
          <Label>you</Label>
          <p className="whitespace-pre-wrap">
            {(item.payload as UserMessagePayload).text}
          </p>
        </Card>
      );
    case "assistant_text":
      return <AssistantTextCard payload={item.payload as AssistantTextPayload} />;
    case "tool_call":
      return <ToolCallCard payload={item.payload as ToolCallPayload} />;
    case "permission":
      return (
        <PermissionCard
          payload={item.payload as PermissionTimelinePayload}
          onDecidePermission={props.onDecidePermission}
        />
      );
    case "subtask":
      return (
        <SubtaskCard
          payload={item.payload as SubtaskTimelinePayload}
          {...(props.onCancelSubtask === undefined
            ? {}
            : { onCancelSubtask: props.onCancelSubtask })}
        />
      );
    case "checkpoint":
      return (
        <CheckpointCard
          payload={item.payload as CheckpointTimelinePayload}
          canRestore={props.canRestoreCheckpoint}
          restoreBlockedReason={props.restoreBlockedReason}
          onRestoreCheckpoint={props.onRestoreCheckpoint}
        />
      );
    case "system_note":
      return <SystemNoteCard payload={item.payload as SystemNotePayload} />;
    default:
      return (
        <Card className="text-[#9A9AA0]">
          <span className="font-mono text-[11px]">{item.kind}</span>
        </Card>
      );
  }
}
