"use client";
import { useId, useState } from "react";
import type { SwitchProps } from "../types";
import { cn } from "./cn";

/** Toggle. Controlled when `checked` is set; submits name="on" | "" via a hidden input when `name` is set. */
export function Switch({ name, checked, defaultChecked = false, onChange, label, disabled }: SwitchProps) {
  const [inner, setInner] = useState(defaultChecked);
  const on = checked ?? inner;
  const labelId = useId();

  const toggle = () => {
    if (disabled) return;
    if (checked === undefined) setInner(!on);
    onChange?.(!on);
  };

  return (
    <span className={cn("inline-flex min-h-11 items-center gap-3", disabled && "opacity-45")}>
      <button
        type="button"
        role="switch"
        aria-checked={on}
        aria-labelledby={label ? labelId : undefined}
        disabled={disabled}
        onClick={toggle}
        className={cn(
          "group relative inline-block h-6 w-10 shrink-0 cursor-pointer rounded-full bg-control transition-colors duration-150 ease-one aria-checked:bg-accent",
          // 44x44 touch hit area around the 40x24 visual (same approach as Checkbox).
          "before:absolute before:-inset-x-0.5 before:-inset-y-2.5 before:content-['']",
          "focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent disabled:cursor-not-allowed",
        )}
      >
        <span
          aria-hidden="true"
          className={cn(
            "pointer-events-none absolute left-0.5 top-0.5 block h-5 w-5 rounded-full bg-white shadow-[0_1px_2px_rgb(0_0_0/.2)]",
            "transition-transform duration-150 ease-one group-aria-checked:translate-x-4",
          )}
        />
      </button>
      {label ? (
        <span id={labelId} className="cursor-pointer select-none text-sm text-fg" onClick={toggle}>
          {label}
        </span>
      ) : null}
      {name ? <input type="hidden" name={name} value={on ? "on" : ""} /> : null}
    </span>
  );
}
