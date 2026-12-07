import type { ToolCallPayload } from "@kuro/core";
import { Wrench } from "lucide-react";
import { cn } from "../../../lib/cn";
import { Card, Collapsible } from "./parts";

/** One structured tool call card, collapsed by default. */
export function ToolCallCard({ payload }: { payload: ToolCallPayload }) {
  const statusColor =
    payload.status === "running"
      ? "text-[#B45309]"
      : payload.status === "error"
        ? "text-[#B91C1C]"
        : "text-[#2E7D4F]";
  return (
    <Card className="bg-[#FCFCFD]">
      <Collapsible
        summary={
          <>
            <Wrench size={12} className={statusColor} />
            <span className="font-medium">{payload.tool}</span>
            <span className="truncate text-[#6F6F76]">{payload.label}</span>
            <span className={cn("ml-auto text-[10.5px] uppercase", statusColor)}>
              {payload.status}
            </span>
          </>
        }
      >
        <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-[#4A4A50]">
          {payload.detail ?? "(no detail)"}
        </pre>
      </Collapsible>
    </Card>
  );
}
