"use client";
/** Merge-field picker shared by the sequence and template editors. */
import { Select } from "@one/ui";
import { renderTemplate } from "../../domain/messaging.ts";

export const MERGE_FIELDS = [
  { value: "{{contact.first_name}}", label: "First name" },
  { value: "{{company.name}}", label: "Company name" },
  { value: "{{deal.title}}", label: "Deal title" },
  { value: "{{sender.name}}", label: "Your name" },
  { value: "{{links.unsubscribe}}", label: "Unsubscribe link" },
];

export const SAMPLE_DATA: Record<string, unknown> = {
  contact: { first_name: "Alex", last_name: "Rivera", full_name: "Alex Rivera", email: "alex@example.com", phone: "+1 555 0100", title: "Owner" },
  company: { name: "Northwind Studio", domain: "northwind.example", website: "https://northwind.example" },
  deal: { title: "Website redesign", amount: "12,000.00 USD", expected_close_on: "2026-12-15" },
  links: { unsubscribe: "https://example.com/unsubscribe" },
  agreement: { date: new Date().toISOString().slice(0, 10) },
};

export function preview(text: string, sender: string, workspace: string, singleLine = false): string {
  return renderTemplate(text, { ...SAMPLE_DATA, sender: { name: sender }, workspace: { name: workspace, legal_name: workspace } }, { singleLine }).text;
}

/** Insert `token` at the caret of `el` (or at the end), returning the new value. */
export function insertAtCaret(el: HTMLInputElement | HTMLTextAreaElement | null, value: string, token: string): string {
  if (!el || el.selectionStart == null) return value + token;
  const s = el.selectionStart, e = el.selectionEnd ?? s;
  const next = value.slice(0, s) + token + value.slice(e);
  requestAnimationFrame(() => { el.focus(); el.setSelectionRange(s + token.length, s + token.length); });
  return next;
}

export function MergePicker({ onPick, disabled }: { onPick: (token: string) => void; disabled?: boolean }) {
  return (
    <Select
      aria-label="Insert a field"
      className="w-40"
      value=""
      disabled={disabled}
      onChange={(e) => { if (e.target.value) onPick(e.target.value); }}
      options={[{ value: "", label: "Insert field…" }, ...MERGE_FIELDS]}
    />
  );
}
