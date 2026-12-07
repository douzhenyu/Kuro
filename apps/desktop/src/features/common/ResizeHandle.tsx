import { useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { cn } from "../../lib/cn";

/**
 * The one drag separator every Workbench pane boundary uses.
 *
 * It reports incremental deltas rather than absolute positions, so the consumer
 * simply adds the delta to its own clamped size — no coordinate bookkeeping and
 * no layout thrash during the drag. `axis: "x"` is a vertical bar that resizes a
 * width; `axis: "y"` is a horizontal bar that resizes a height.
 *
 * The pointer listeners are bound once per drag, so the callback is read from a
 * ref: a handler re-created by a parent render (a new closure over a fresh
 * height) must take effect immediately instead of being frozen at pointerdown
 * (B#P2-5).
 */
export interface ResizeHandleProps {
  axis: "x" | "y";
  /** Called with the pointer delta in px since the previous move event. */
  onDrag(deltaPx: number): void;
  label: string;
  className?: string;
}

export function ResizeHandle({ axis, onDrag, label, className }: ResizeHandleProps) {
  const [dragging, setDragging] = useState(false);
  const last = useRef(0);
  // Always the newest handler, even mid-drag.
  const onDragRef = useRef(onDrag);
  onDragRef.current = onDrag;

  const onPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    // Prevent the drag from selecting text across the whole window.
    event.preventDefault();
    last.current = axis === "x" ? event.clientX : event.clientY;
    setDragging(true);

    const move = (moveEvent: PointerEvent) => {
      const current = axis === "x" ? moveEvent.clientX : moveEvent.clientY;
      const delta = current - last.current;
      last.current = current;
      if (delta !== 0) onDragRef.current(delta);
    };
    const up = () => {
      setDragging(false);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
  };

  return (
    <div
      role="separator"
      aria-orientation={axis === "x" ? "vertical" : "horizontal"}
      aria-label={label}
      onPointerDown={onPointerDown}
      className={cn(
        "group relative z-10 shrink-0 select-none",
        axis === "x" ? "w-[3px] cursor-col-resize" : "h-[3px] cursor-row-resize",
        className,
      )}
    >
      <span
        className={cn(
          "pointer-events-none absolute inset-0 transition-colors",
          dragging
            ? "bg-[#1D1D1F]/25"
            : "bg-transparent group-hover:bg-[#1D1D1F]/15",
        )}
      />
    </div>
  );
}
