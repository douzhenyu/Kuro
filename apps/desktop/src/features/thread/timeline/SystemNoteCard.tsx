import type { SystemNotePayload } from "@kuro/core";
import { ArrowRightLeft, CircleAlert, Info } from "lucide-react";
import { cn } from "../../../lib/cn";
import { Card } from "./parts";

/** `turnRunner.ts` / `delegator.ts` word a Harness switch exactly this way. */
const HANDOFF = /\b(hand\s?off|handed\s+off|switched\s+harness)\b/i;

/** A Harness switch is a hand-off, not an error: it gets its own indigo tone. */
export function isHandoffNote(payload: SystemNotePayload): boolean {
  return payload.level === "info" && HANDOFF.test(payload.message);
}

/** Interrupt notices, Harness-switch handoffs, and error explanations. */
export function SystemNoteCard({ payload }: { payload: SystemNotePayload }) {
  const handoff = isHandoffNote(payload);
  const tone = handoff
    ? "border-[#D7DBF8] bg-[#F6F7FF] text-[#353B7D]"
    : payload.level === "error"
      ? "border-[#F0C6C6] bg-[#FFF7F7] text-[#8A1F1F]"
      : payload.level === "warn"
        ? "border-[#F0D4A8] bg-[#FFFBF2] text-[#8A5A12]"
        : "border-[#E7E7EA] bg-[#FAFAFB] text-[#4A4A50]";
  const Icon = handoff ? ArrowRightLeft : payload.level === "info" ? Info : CircleAlert;
  return (
    <Card className={cn("flex items-start gap-2", tone)}>
      <Icon size={12} className="mt-0.5 shrink-0" />
      <span className="whitespace-pre-wrap text-[11.5px]">{payload.message}</span>
    </Card>
  );
}
