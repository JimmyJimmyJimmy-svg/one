/**
 * Public form submissions: field validation, honeypot, consent capture and the contact fields that go to
 * the CRM. Input arrives as a flat record (from urlencoded or JSON bodies); nothing from it is trusted.
 */
import type { FormFieldDef } from "./blocks.ts";
import { normalizeEmail } from "./text.ts";

export interface FormDef {
  id: string;
  fields: FormFieldDef[];
  /** If set, a consent checkbox is shown; ticking it is express consent to marketing email. */
  consentLabel?: string | null;
}

export interface CleanSubmission {
  email: string;
  name: string | null;
  phone: string | null;
  company: string | null;
  /** All declared fields, cleaned. Undeclared input keys are dropped. */
  fields: Record<string, string | boolean>;
  consentGiven: boolean;
}

export type SubmissionResult =
  | { ok: true; value: CleanSubmission }
  | { ok: false; spam: true }
  | { ok: false; spam: false; errors: Record<string, string> };

const MAX_FIELD = 4000;
const KEY = /^[a-z][a-z0-9_]{0,39}$/;
const FIELD_TYPES = new Set(["text", "email", "tel", "textarea", "select", "checkbox"]);

/** Form definition checks (editor-side). Every form must collect an email. */
export function validateFormDef(def: Pick<FormDef, "fields">): string[] {
  const errors: string[] = [];
  const keys = new Set<string>();
  if (def.fields.length === 0 || def.fields.length > 20) errors.push("A form needs between 1 and 20 fields.");
  for (const f of def.fields) {
    if (!FIELD_TYPES.has(f.type)) errors.push(`Field "${f.label}": unknown field type.`);
    if (!KEY.test(f.key)) errors.push(`Field "${f.label}": key must be lowercase letters, digits or _.`);
    if (f.key.startsWith("_")) errors.push(`Field "${f.label}": keys starting with _ are reserved.`);
    if (keys.has(f.key)) errors.push(`Field key "${f.key}" is used twice.`);
    keys.add(f.key);
    if (!f.label.trim()) errors.push(`Field "${f.key}" needs a label.`);
    if (f.type === "select" && !(f.options && f.options.length > 0)) errors.push(`Field "${f.label}": add at least one option.`);
  }
  const email = def.fields.find((f) => f.type === "email");
  if (!email) errors.push("Add an email field so you can follow up.");
  else if (!email.required) errors.push("The email field must be required.");
  return errors;
}

const truthy = (v: unknown) => v === true || v === "yes" || v === "on" || v === "true" || v === "1";

export function cleanSubmission(def: FormDef, rawInput: unknown, opts: { minFillMs?: number; elapsedMs?: number } = {}): SubmissionResult {
  const input: Record<string, unknown> = rawInput && typeof rawInput === "object" && !Array.isArray(rawInput) ? (rawInput as Record<string, unknown>) : {};
  // Honeypot filled (any non-empty value, including repeated keys), or (when the caller passes elapsedMs) submitted
  // faster than a person could type or with a garbled timer: spam (respond as success, store nothing). The hosted page
  // runs its own timer gate first (sites/public.tsx) and asks people to send again instead of dropping them.
  const hp = input._hp;
  if (hp !== undefined && hp !== null && !(typeof hp === "string" && hp.trim() === "")) return { ok: false, spam: true };
  if (opts.elapsedMs !== undefined && !(Number.isFinite(opts.elapsedMs) && opts.elapsedMs >= (opts.minFillMs ?? 1500))) return { ok: false, spam: true };

  const errors: Record<string, string> = {};
  const fields: Record<string, string | boolean> = {};
  let email: string | null = null;
  for (const f of def.fields) {
    const raw = input[f.key];
    if (f.type === "checkbox") {
      const v = truthy(raw);
      if (f.required && !v) errors[f.key] = "Please tick this box.";
      fields[f.key] = v;
      continue;
    }
    const v = typeof raw === "string" ? raw.trim() : typeof raw === "number" ? String(raw) : "";
    if (!v) {
      if (f.required) errors[f.key] = `${f.label} is required.`;
      continue;
    }
    if (v.length > MAX_FIELD) { errors[f.key] = `${f.label} is too long.`; continue; }
    if (f.type === "email") {
      const n = normalizeEmail(v);
      if (!n) { errors[f.key] = "Enter a valid email address."; continue; }
      email ??= n;
      fields[f.key] = n;
      continue;
    }
    if (f.type === "tel" && !/^[+()\d\s.-]{6,30}$/.test(v)) { errors[f.key] = "Enter a valid phone number."; continue; }
    if (f.type === "select" && !(f.options ?? []).includes(v)) { errors[f.key] = "Choose one of the options."; continue; }
    fields[f.key] = v;
  }
  if (Object.keys(errors).length > 0) return { ok: false, spam: false, errors };
  if (!email) return { ok: false, spam: false, errors: { _form: "An email address is required." } };

  const pick = (...keys: string[]) => {
    for (const k of keys) {
      const v = fields[k];
      if (typeof v === "string" && v) return v;
    }
    return null;
  };
  const first = pick("first_name", "firstname");
  const last = pick("last_name", "lastname");
  const name = pick("name", "full_name") ?? ([first, last].filter(Boolean).join(" ") || null);
  const tel = def.fields.find((f) => f.type === "tel" && typeof fields[f.key] === "string");
  return {
    ok: true,
    value: {
      email,
      name,
      phone: tel ? (fields[tel.key] as string) : null,
      company: pick("company", "company_name", "business"),
      fields,
      consentGiven: !!def.consentLabel && truthy(input._consent),
    },
  };
}
