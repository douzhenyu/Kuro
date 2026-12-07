import { cn } from "../../lib/cn";

/**
 * A two-or-more option picker for the dialogs.
 *
 * Segmented buttons beat a `<select>` for two-value choices: the options and the
 * current one are both visible without opening anything.
 */
export interface SegmentedOption<T extends string> {
  value: T;
  label: string;
  hint?: string;
  /** A choice the current context forbids (e.g. a read-only Harness). */
  disabled?: boolean;
}

export interface SegmentedProps<T extends string> {
  options: SegmentedOption<T>[];
  value: T;
  onChange(next: T): void;
}

export function Segmented<T extends string>({
  options,
  value,
  onChange,
}: SegmentedProps<T>) {
  return (
    <div className="flex gap-1.5">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          disabled={option.disabled === true}
          onClick={() => onChange(option.value)}
          aria-pressed={value === option.value}
          title={option.hint}
          className={cn(
            "flex-1 rounded-md border px-2 py-1 text-left text-[11px]",
            value === option.value
              ? "border-[#1D1D1F] bg-[#F6F6F8] font-medium text-[#1D1D1F]"
              : "border-[#E1E1E5] text-[#6F6F76] hover:bg-[#F7F7F9]",
            option.disabled === true &&
              "cursor-not-allowed border-[#EDEDF1] text-[#C4C4CA] hover:bg-white",
          )}
        >
          <span className="block">{option.label}</span>
          {option.hint !== undefined && (
            <span className="block text-[10px] font-normal text-[#9A9AA0]">
              {option.hint}
            </span>
          )}
        </button>
      ))}
    </div>
  );
}
