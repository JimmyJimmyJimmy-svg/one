/**
 * Rule-based segments: a rule is `{ all: [...] }` or `{ any: [...] }` of conditions or nested rules.
 * Evaluated against a plain audience-contact snapshot, so the same code serves the DB-less unit tests,
 * a preview count in the UI, and the send-time membership check.
 */

export type Consent = "subscribed" | "unsubscribed" | "bounced" | "complained" | "pending";

/** The fields of a mirror contact that rules can see. */
export interface AudienceContact {
  email: string;
  name?: string | null;
  consent: Consent;
  tags: string[];
  /** Free-form attributes mirrored from CRM (stage, company, customer, ...). */
  attrs: Record<string, unknown>;
  createdAt: string;
  lastEngagedAt?: string | null;
}

export type Operator =
  | "eq" | "neq" | "contains" | "not_contains" | "in" | "not_in"
  | "gt" | "gte" | "lt" | "lte" | "exists" | "not_exists"
  | "has_tag" | "lacks_tag" | "within_days" | "older_than_days";

export interface Condition {
  /** `email`, `name`, `consent`, `tags`, `created_at`, `last_engaged_at`, or `attrs.<key>`. */
  field: string;
  op: Operator;
  value?: unknown;
}

export type Rule = { all: Array<Rule | Condition> } | { any: Array<Rule | Condition> };

export const MAX_RULE_DEPTH = 3;
export const MAX_CONDITIONS = 25;

const FIELDS = new Set(["email", "name", "consent", "tags", "created_at", "last_engaged_at"]);
const OPERATORS = new Set<Operator>([
  "eq", "neq", "contains", "not_contains", "in", "not_in", "gt", "gte", "lt", "lte",
  "exists", "not_exists", "has_tag", "lacks_tag", "within_days", "older_than_days",
]);
const NO_VALUE = new Set<Operator>(["exists", "not_exists"]);
const DAY_MS = 86_400_000;

function isCondition(node: Rule | Condition): node is Condition {
  return typeof (node as Condition).field === "string";
}

/** Returns a list of human-readable problems; empty list = valid. */
export function validateRule(rule: unknown): string[] {
  const errors: string[] = [];
  let count = 0;
  const walk = (node: unknown, depth: number, path: string): void => {
    if (!node || typeof node !== "object") {
      errors.push(`${path}: must be an object`);
      return;
    }
    const n = node as Record<string, unknown>;
    if ("field" in n) {
      count++;
      const field = n.field;
      const op = n.op as Operator;
      if (typeof field !== "string" || !(FIELDS.has(field) || /^attrs\.[a-zA-Z0-9_]{1,40}$/.test(field))) {
        errors.push(`${path}: unknown field ${JSON.stringify(field)}`);
      }
      if (!OPERATORS.has(op)) errors.push(`${path}: unknown operator ${JSON.stringify(n.op)}`);
      else if (!NO_VALUE.has(op) && n.value === undefined) errors.push(`${path}: operator ${op} needs a value`);
      else if ((op === "in" || op === "not_in") && !Array.isArray(n.value)) errors.push(`${path}: ${op} needs a list`);
      else if ((op === "within_days" || op === "older_than_days") && !(typeof n.value === "number" && n.value >= 0)) {
        errors.push(`${path}: ${op} needs a number of days`);
      }
      return;
    }
    const key = "all" in n ? "all" : "any" in n ? "any" : null;
    if (!key || Object.keys(n).length !== 1) {
      errors.push(`${path}: must have exactly one of "all" or "any"`);
      return;
    }
    if (depth > MAX_RULE_DEPTH) {
      errors.push(`${path}: nested deeper than ${MAX_RULE_DEPTH}`);
      return;
    }
    const children = n[key];
    if (!Array.isArray(children) || children.length === 0) {
      errors.push(`${path}.${key}: must be a non-empty list`);
      return;
    }
    children.forEach((child, i) => walk(child, depth + 1, `${path}.${key}[${i}]`));
  };
  walk(rule, 1, "rule");
  if (count > MAX_CONDITIONS) errors.push(`rule: more than ${MAX_CONDITIONS} conditions`);
  return errors;
}

function read(contact: AudienceContact, field: string): unknown {
  switch (field) {
    case "email": return contact.email;
    case "name": return contact.name ?? null;
    case "consent": return contact.consent;
    case "tags": return contact.tags;
    case "created_at": return contact.createdAt;
    case "last_engaged_at": return contact.lastEngagedAt ?? null;
    default: {
      const key = field.slice(6);
      const attrs = contact.attrs && typeof contact.attrs === "object" ? contact.attrs : {};
      return field.startsWith("attrs.") && Object.hasOwn(attrs, key) ? attrs[key] : undefined;
    }
  }
}

const lower = (v: unknown) => (typeof v === "string" ? v.toLowerCase() : v);

function compare(a: unknown, b: unknown): number | null {
  if (typeof a === "number" && typeof b === "number") return a - b;
  if (typeof a === "string" && typeof b === "string") {
    const na = Number(a), nb = Number(b);
    if (a.trim() !== "" && b.trim() !== "" && !Number.isNaN(na) && !Number.isNaN(nb)) return na - nb;
    const da = Date.parse(a), db = Date.parse(b);
    if (!Number.isNaN(da) && !Number.isNaN(db)) return da - db;
    return a.localeCompare(b);
  }
  if (typeof a === "number" && typeof b === "string" && b.trim() !== "" && !Number.isNaN(Number(b))) return a - Number(b);
  return null;
}

function test(contact: AudienceContact, c: Condition, now: Date): boolean {
  const v = read(contact, c.field);
  const present = v !== undefined && v !== null && v !== "" && !(Array.isArray(v) && v.length === 0);
  switch (c.op) {
    case "exists": return present;
    case "not_exists": return !present;
    case "eq": return lower(v) === lower(c.value);
    case "neq": return lower(v) !== lower(c.value);
    case "contains":
    case "not_contains": {
      const hit = Array.isArray(v)
        ? v.some((x) => lower(x) === lower(c.value))
        : typeof v === "string" && typeof c.value === "string" && v.toLowerCase().includes(c.value.toLowerCase());
      return c.op === "contains" ? hit : !hit;
    }
    case "in":
    case "not_in": {
      const list = Array.isArray(c.value) ? c.value.map(lower) : [];
      const hit = list.includes(lower(v));
      return c.op === "in" ? hit : !hit;
    }
    case "gt": case "gte": case "lt": case "lte": {
      if (!present) return false;
      const d = compare(v, c.value);
      if (d === null) return false;
      return c.op === "gt" ? d > 0 : c.op === "gte" ? d >= 0 : c.op === "lt" ? d < 0 : d <= 0;
    }
    case "has_tag": return contact.tags.some((t) => t.toLowerCase() === String(c.value).toLowerCase());
    case "lacks_tag": return !contact.tags.some((t) => t.toLowerCase() === String(c.value).toLowerCase());
    case "within_days":
    case "older_than_days": {
      if (typeof v !== "string") return false; // never-engaged contacts match neither window
      const t = Date.parse(v);
      if (Number.isNaN(t)) return false;
      const ageDays = (now.getTime() - t) / DAY_MS;
      return c.op === "within_days" ? ageDays <= Number(c.value) : ageDays > Number(c.value);
    }
  }
}

/** True when the contact matches the rule. Invalid rules match nobody (fail closed). */
export function matchesRule(contact: AudienceContact, rule: Rule, now: Date = new Date()): boolean {
  const evalNode = (node: Rule | Condition): boolean => {
    if (isCondition(node)) return test(contact, node, now);
    if ("all" in node) return node.all.length > 0 && node.all.every(evalNode);
    return node.any.length > 0 && node.any.some(evalNode);
  };
  return validateRule(rule).length === 0 && evalNode(rule);
}

/** Filter a list of contacts by rule (used for previews and in-memory fan-out). */
export function filterByRule<T extends AudienceContact>(contacts: T[], rule: Rule, now: Date = new Date()): T[] {
  if (validateRule(rule).length > 0) return [];
  return contacts.filter((c) => matchesRule(c, rule, now));
}

/**
 * The rule with its "consent is subscribed" filter removed, for finding who a send leaves out for lack of permission
 * (W2 checker 6 J3b: "Everyone subscribed" is itself a consent filter, so people who lose permission drop out of it
 * and were never shown as skipped). "all" = nothing else constrains the audience. null = no such filter, or consent
 * used any other way (inside "any", "is unsubscribed", "is not ..."): then the members are listed as they are.
 */
export function withoutConsent(rule: Rule): Rule | "all" | null {
  let found = false;
  let other = false;
  const isSubscribedFilter = (c: Condition) =>
    (c.op === "eq" && String(c.value).toLowerCase() === "subscribed") ||
    (c.op === "in" && Array.isArray(c.value) && c.value.length === 1 && String(c.value[0]).toLowerCase() === "subscribed");
  const strip = (node: Rule | Condition, underAny: boolean): Rule | Condition | "all" => {
    if (isCondition(node)) {
      if (node.field !== "consent") return node;
      if (underAny || !isSubscribedFilter(node)) { other = true; return node; }
      found = true;
      return "all";
    }
    if ("any" in node) return { any: node.any.map((k) => strip(k, true) as Rule | Condition) };
    const keep = node.all.map((k) => strip(k, underAny)).filter((k): k is Rule | Condition => k !== "all");
    return keep.length ? { all: keep } : "all";
  };
  const out = strip(rule, false);
  if (!found || other) return null;
  return out === "all" ? "all" : isCondition(out) ? { all: [out] } : out;
}
