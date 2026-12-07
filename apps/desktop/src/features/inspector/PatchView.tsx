import { cn } from "../../lib/cn";

/** A coloured, scrollable unified diff for one file. */
export function PatchView({ patch }: { patch: string }) {
  if (patch.trim().length === 0) {
    return <p className="px-2 py-1 text-[10.5px] text-[#9A9AA0]">(binary or empty)</p>;
  }
  return (
    <pre className="max-h-72 overflow-auto bg-[#FAFAFB] px-2 py-1 font-mono text-[10.5px] leading-[1.5]">
      {patch.split("\n").map((line, index) => (
        <div
          key={`${index}-${line.slice(0, 24)}`}
          className={cn(
            "whitespace-pre",
            line.startsWith("+") && "bg-[#EDF9F1] text-[#22643F]",
            line.startsWith("-") && "bg-[#FDEEEE] text-[#8A1F1F]",
            line.startsWith("@@") && "text-[#5A4FCF]",
            !/^[+\-@]/.test(line) && "text-[#4A4A50]",
          )}
        >
          {line.length === 0 ? " " : line}
        </div>
      ))}
    </pre>
  );
}
