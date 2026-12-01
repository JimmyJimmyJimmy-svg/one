"use client";
/** Period dropdown that applies as soon as it changes (same as tapping a chip on desktop). Submits its GET form. */
import { Select } from "@one/ui";

export function PeriodSelect({ value, options }: { value: string; options: { value: string; label: string }[] }) {
  return (
    <Select id="period-select" name="period" defaultValue={value} aria-label="Period" className="min-w-0 flex-1 @sm/main:max-w-xs [&_select]:h-11"
      options={options} onChange={(e) => e.currentTarget.form?.requestSubmit()} />
  );
}
