import { Children, cloneElement, isValidElement, type ReactElement } from "react";
import type { FieldProps, InputProps, SelectProps, TextareaProps } from "../types";
import { cn } from "./cn";
import { Icon } from "./Icon";

/** Shared control look (Daylight). No height here: module code adds its own (h-9 / h-10 / textarea min-h), so Input
 *  and Select set theirs below. aria-invalid="true" is the error hook (danger border + inner ring). */
export const controlClass =
  "w-full rounded-md border border-control bg-surface px-3.5 text-sm text-fg placeholder:text-faint transition-colors " +
  "focus-visible:border-accent focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent " +
  "aria-[invalid=true]:border-danger aria-[invalid=true]:shadow-[inset_0_0_0_1px_rgb(var(--one-danger))] " +
  "disabled:cursor-not-allowed disabled:bg-subtle disabled:text-faint";

export function Input({ className, type = "text", ...rest }: InputProps) {
  return <input type={type} className={cn(controlClass, "block h-10 max-lg:h-11", className)} {...rest} />;
}

export function Textarea({ className, rows = 4, ...rest }: TextareaProps) {
  return <textarea rows={rows} className={cn(controlClass, "block min-h-24 py-2.5 leading-6", className)} {...rest} />;
}

export function Select({ options, className, ...rest }: SelectProps) {
  return (
    <div className={cn("relative", className)}>
      <select className={cn(controlClass, "block h-10 max-lg:h-11 cursor-pointer appearance-none truncate pr-10")} {...rest}>
        {options.map((o) => (
          <option key={o.value} value={o.value}>
            {o.label}
          </option>
        ))}
      </select>
      <Icon name="chevron-down" size={16} className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-faint" />
    </div>
  );
}

/** Label + control + hint/error. When `htmlFor` is set and the child is a single element, wires aria-describedby / aria-invalid. */
export function Field({ label, htmlFor, hint, error, children }: FieldProps) {
  const hintId = htmlFor && hint ? `${htmlFor}-hint` : undefined;
  const errorId = htmlFor && error ? `${htmlFor}-error` : undefined;
  const describedBy = [errorId, hintId].filter(Boolean).join(" ") || undefined;

  let control = children;
  const only = Children.count(children) === 1 ? Children.toArray(children)[0] : null;
  if (htmlFor && isValidElement(only)) {
    const el = only as ReactElement<Record<string, unknown>>;
    control = cloneElement(el, {
      id: (el.props.id as string | undefined) ?? htmlFor,
      "aria-describedby": describedBy,
      "aria-invalid": error ? true : el.props["aria-invalid"],
    });
  }

  return (
    <div className="flex flex-col gap-1.5">
      <label htmlFor={htmlFor} className="text-[13px] font-semibold text-fg">
        {label}
      </label>
      {control}
      {error ? (
        <p id={errorId} className="flex items-center gap-1.5 text-[13px] font-medium text-danger" role="alert">
          <Icon name="circle-alert" size={14} className="shrink-0" />
          {error}
        </p>
      ) : hint ? (
        <p id={hintId} className="text-[13px] text-faint">
          {hint}
        </p>
      ) : null}
    </div>
  );
}
