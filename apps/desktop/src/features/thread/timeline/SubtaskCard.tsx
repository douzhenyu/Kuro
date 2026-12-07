import type { SubtaskTimelinePayload } from "@kuro/core";
import { Bot } from "lucide-react";
import { Card, Collapsible, shortSha } from "./parts";

/** A `delegate`-spawned sub-agent card, collapsed to one line until opened. */
export function SubtaskCard({ payload }: { payload: SubtaskTimelinePayload }) {
  return (
    <Card className="bg-[#FCFCFD]">
      <Collapsible
        summary={
          <>
            <Bot size={12} className="text-[#5A5AC0]" />
            <span className="font-medium">{payload.agentLabel}</span>
            <span className="text-[10.5px] uppercase text-[#9A9AA0]">
              {payload.harnessId} · {payload.state}
            </span>
          </>
        }
      >
        <p className="whitespace-pre-wrap text-[11.5px] text-[#4A4A50]">
          {payload.objective}
        </p>
        {payload.summary ? (
          <p className="mt-1.5 whitespace-pre-wrap text-[11.5px] text-[#3A3A40]">
            {payload.summary}
          </p>
        ) : null}
        {payload.commit ? (
          <p className="mt-1 font-mono text-[10.5px] text-[#9A9AA0]">
            commit {shortSha(payload.commit)}
          </p>
        ) : null}
        {payload.error ? (
          <p className="mt-1 text-[11px] text-[#B91C1C]">{payload.error}</p>
        ) : null}
      </Collapsible>
    </Card>
  );
}
