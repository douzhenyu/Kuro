import { useState } from "react";
import type { PermissionTimelinePayload } from "@kuro/core";
import { Check, ShieldQuestion, X } from "lucide-react";
import { cn } from "../../../lib/cn";
import { Card, Label } from "./parts";

/** The inline Approval Card; the Daemon keeps the Thread `running` around it. */
export function PermissionCard({
  payload,
  onDecidePermission,
}: {
  payload: PermissionTimelinePayload;
  onDecidePermission(
    requestId: string,
    decision: "allow" | "deny",
    note?: string,
  ): void | Promise<void>;
}) {
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const pending = payload.state === "pending";

  const decide = async (decision: "allow" | "deny") => {
    setBusy(true);
    try {
      await onDecidePermission(payload.requestId, decision, note.trim() || undefined);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Card
      className={cn(
        "border-[#F0D4A8] bg-[#FFFBF2]",
        payload.state === "denied" && "border-[#F0C6C6] bg-[#FFF7F7]",
        payload.state === "allowed" && "border-[#CBE6D6] bg-[#F6FCF8]",
      )}
    >
      <Label>
        <ShieldQuestion size={11} /> permission · {payload.actionKind}
      </Label>
      <p className="font-medium text-[#1D1D1F]">{payload.action}</p>
      <p className="mt-0.5 text-[11.5px] text-[#6F6F76]">{payload.reason}</p>
      {pending ? (
        <div className="mt-2 flex flex-wrap items-center gap-2">
          <input
            value={note}
            onChange={(event) => setNote(event.target.value)}
            placeholder="optional note"
            aria-label="Decision note"
            className="min-w-0 flex-1 rounded-md border border-[#E7E7EA] bg-white px-2 py-1 text-[11.5px] outline-none focus:border-[#1D1D1F]"
          />
          <button
            type="button"
            disabled={busy}
            onClick={() => void decide("allow")}
            className="flex items-center gap-1 rounded-md bg-[#1D1D1F] px-2.5 py-1 text-[11.5px] text-white hover:bg-black disabled:opacity-50"
          >
            <Check size={11} /> Allow
          </button>
          <button
            type="button"
            disabled={busy}
            onClick={() => void decide("deny")}
            className="flex items-center gap-1 rounded-md border border-[#E1CDCD] bg-white px-2.5 py-1 text-[11.5px] text-[#B91C1C] hover:bg-[#FFF1F1] disabled:opacity-50"
          >
            <X size={11} /> Deny
          </button>
        </div>
      ) : (
        <p className="mt-1.5 text-[11px] font-medium uppercase tracking-[0.06em] text-[#6F6F76]">
          {payload.state}
          {payload.decisionNote ? ` · ${payload.decisionNote}` : ""}
        </p>
      )}
    </Card>
  );
}
