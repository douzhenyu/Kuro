import type { SystemNotePayload } from "@kuro/core";
import { CircleAlert, Info } from "lucide-react";
import { cn } from "../../../lib/cn";
import { Card } from "./parts";

/** Interrupt notices, Harness-switch handoffs, and error explanations. */
export function SystemNoteCard({ payload }: { payload: SystemNotePayload }) {
  const tone =
    payload.level === "error"
      ? "border-[#F0C6C6] bg-[#FFF7F7] text-[#8A1F1F]"
      : payload.level === "warn"
        ? "border-[#F0D4A8] bg-[#FFFBF2] text-[#8A5A12]"
        : "border-[#E7E7EA] bg-[#FAFAFB] text-[#4A4A50]";
  return (
    <Card className={cn("flex items-start gap-2", tone)}>
      {payload.level === "info" ? (
        <Info size={12} className="mt-0.5 shrink-0" />
      ) : (
        <CircleAlert size={12} className="mt-0.5 shrink-0" />
      )}
      <span className="whitespace-pre-wrap text-[11.5px]">{payload.message}</span>
    </Card>
  );
}
