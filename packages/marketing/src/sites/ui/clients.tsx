"use client";
/** Interactive pieces of the website screens. Each is a thin client of the sites api (same calls an agent makes). */
import { useState } from "react";
import { useRouter } from "next/navigation";
import { Button, ConfirmDialog, Field, Icon, Input, Modal, Select, Switch, toast } from "@one/ui";
import type { FormFieldDef } from "../../domain/blocks.ts";
import type { SiteTheme } from "../../domain/render.ts";
import { normalizePath } from "../../domain/sites.ts";
import { slugify } from "../../domain/text.ts";
import { AiUnavailable, type AiState } from "../../shared/ai.tsx";
import { ErrorList, TAP, TextField, call, callDetailed, errorsOf } from "./shared.tsx";

const base = (slug: string) => `/w/${slug}/marketing/sites`;

/* ───────────── site address ───────────── */

/** A site's public address in readable form, with Copy link and Open (new tab). `compact` for list cards. */
export function SiteAddress({ url, display, compact = false }: { url: string; display: string; compact?: boolean }) {
  async function copy() {
    try {
      await navigator.clipboard.writeText(url);
      toast("Link copied.", { tone: "success" });
    } catch {
      toast("Copy this link:", { description: url });
    }
  }
  return (
    <div className={`flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 ${compact ? "" : "text-sm"}`}>
      <span className="flex min-w-0 items-center gap-1.5 text-fg" title={url}>
        <Icon name="globe" size={16} className="shrink-0 text-muted" />
        <span className="truncate font-medium">{display}</span>
      </span>
      <span className="flex items-center gap-2">
        <Button variant="secondary" size={compact ? "sm" : "md"} icon="copy" className={TAP} onClick={copy}>Copy link</Button>
        <a href={url} target="_blank" rel="noopener noreferrer"
          className={`inline-flex items-center gap-1.5 rounded-full border border-control bg-surface font-semibold text-fg hover:bg-subtle ${compact ? "h-8 px-3.5 text-[13px] max-lg:h-11" : "h-10 px-[18px] text-sm max-lg:h-11"}`}>
          <Icon name="external-link" size={compact ? 14 : 16} />Open site
        </a>
      </span>
    </div>
  );
}

/* ───────────── new site ───────────── */

export function NewSiteButton({ slug, label = "New site", variant = "primary" }: { slug: string; label?: string; variant?: "primary" | "secondary" }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [address, setAddress] = useState("");
  const [touched, setTouched] = useState(false);
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  const suggested = touched ? address : slugify(name, 40);

  async function create() {
    if (!name.trim()) return setErrors(["Give your site a name."]);
    setBusy(true);
    setErrors([]);
    try {
      const out = await callDetailed<{ site: { id: string }; homePageId: string }>(slug, "sites", "POST", { name, ...(suggested ? { slug: suggested } : {}) });
      toast("Site created. Edit your home page, then publish.", { tone: "success" });
      router.push(`${base(slug)}/${out.site.id}/pages/${out.homePageId}`);
    } catch (e) {
      setErrors(errorsOf(e));
      setBusy(false);
    }
  }

  return (
    <>
      <Button variant={variant} icon="plus" className={TAP} onClick={() => setOpen(true)}>{label}</Button>
      <Modal open={open} onClose={() => setOpen(false)} title="New site"
        footer={<><Button variant="ghost" className={TAP} onClick={() => setOpen(false)}>Cancel</Button><Button className={TAP} loading={busy} onClick={create}>Create site</Button></>}>
        <form className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); void create(); }}>
          <TextField id="site-name" label="Site name" value={name} maxLength={80} onChange={setName} placeholder="Maple Street Bakery" hint="Usually your business name." />
          <TextField id="site-slug" label="Web address" value={suggested} maxLength={40} onChange={(v) => { setTouched(true); setAddress(v.toLowerCase()); }}
            hint="Lowercase letters, digits and hyphens. You can change it later." />
          <ErrorList errors={errors} />
          <p className="text-xs text-muted">We start you with a home page and a contact form. Nothing is public until you publish.</p>
        </form>
      </Modal>
    </>
  );
}

/* ───────────── new page ───────────── */

export function NewPageButton({ slug, siteId, aiEnabled, aiOff = "off", forms, primary = true }: { slug: string; siteId: string; aiEnabled: boolean; aiOff?: AiState; forms: Array<{ id: string; name: string }>; primary?: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [title, setTitle] = useState("");
  const [path, setPath] = useState("");
  const [pathTouched, setPathTouched] = useState(false);
  const [kind, setKind] = useState<"landing" | "page">("landing");
  const [brief, setBrief] = useState("");
  const [formId, setFormId] = useState(forms[0]?.id ?? "");
  const [busy, setBusy] = useState<"create" | "draft" | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const addr = pathTouched ? path : `/${slugify(title, 50)}`;

  async function create(withDraft: boolean) {
    if (!title.trim()) return setErrors(["Add a page title."]);
    if (normalizePath(addr) === null || addr === "/") return setErrors(["Choose a page address like /spring-offer."]);
    setBusy(withDraft ? "draft" : "create");
    setErrors([]);
    try {
      let extra: Record<string, unknown> = {};
      if (withDraft) {
        const d = await callDetailed<{ title: string; metaDescription: string; blocks: unknown[] }>(slug, "pages/draft", "POST", { brief, formId: formId || null });
        extra = { title: title.trim() || d.title, metaDescription: d.metaDescription || null, blocks: d.blocks };
      } else if (kind === "landing" && formId) {
        extra = { blocks: [
          { type: "hero", heading: title.trim(), subheading: "One sentence on who it is for and what they get.", ctaLabel: "Get started", ctaHref: "#form" },
          { type: "text", heading: "What you get", body: "Explain the offer in a few short paragraphs." },
          { type: "form", formId, heading: "Get in touch" },
        ] };
      }
      const out = await callDetailed<{ page: { id: string } }>(slug, "pages", "POST", { siteId, title: title.trim(), path: addr, kind, ...extra });
      router.push(`${base(slug)}/${siteId}/pages/${out.page.id}`);
    } catch (e) {
      setErrors(errorsOf(e));
      setBusy(null);
    }
  }

  return (
    <>
      <Button variant={primary ? "primary" : "secondary"} icon="plus" className={TAP} onClick={() => setOpen(true)}>New page</Button>
      <Modal open={open} onClose={() => setOpen(false)} title="New page"
        footer={<><Button variant="ghost" className={TAP} onClick={() => setOpen(false)}>Cancel</Button><Button className={TAP} loading={busy === "create"} disabled={!!busy} onClick={() => create(false)}>Create page</Button></>}>
        <form className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); void create(false); }}>
          <TextField id="page-title" label="Page title" value={title} maxLength={120} onChange={setTitle} placeholder="Spring offer" />
          <TextField id="page-path" label="Page address" value={addr} onChange={(v) => { setPathTouched(true); setPath(v); }}
            error={addr.length > 1 && normalizePath(addr) === null ? "Use lowercase letters, digits and hyphens, like /spring-offer." : undefined} />
          <Field label="Page type" htmlFor="page-kind" hint="Landing pages hide the site menu so visitors focus on one action.">
            <Select id="page-kind" className={TAP} value={kind} onChange={(e) => setKind(e.target.value as "landing" | "page")}
              options={[{ value: "landing", label: "Landing page (no menu)" }, { value: "page", label: "Page (with site menu)" }]} />
          </Field>
          {kind === "landing" && forms.length ? (
            <Field label="Form on the page" htmlFor="page-form">
              <Select id="page-form" className={TAP} value={formId} onChange={(e) => setFormId(e.target.value)}
                options={[{ value: "", label: "No form" }, ...forms.map((f) => ({ value: f.id, label: f.name }))]} />
            </Field>
          ) : null}
          {aiEnabled ? (
            <div className="flex flex-col gap-2 rounded-[16px] bg-subtle p-4">
              <TextField id="page-brief" label="Or describe the page and get a first draft" multiline rows={3} value={brief} maxLength={1500} onChange={setBrief}
                placeholder="A page for our spring lawn-care package for homeowners in Oakville: what's included, price from $199, book a free quote." />
              <Button variant="secondary" icon="sparkles" className={`self-start ${TAP}`} loading={busy === "draft"} disabled={!!busy || brief.trim().length < 15} onClick={() => create(true)}>Draft the page</Button>
            </div>
          ) : (
            <AiUnavailable state={aiOff || "off"} what="Drafting a page from a short description" slug={slug} />
          )}
          <ErrorList errors={errors} />
        </form>
      </Modal>
    </>
  );
}

/* ───────────── new form ───────────── */

export function NewFormButton({ slug, siteId, primary = true }: { slug: string; siteId: string; primary?: boolean }) {
  const router = useRouter();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [errors, setErrors] = useState<string[]>([]);
  async function create() {
    setBusy(true);
    setErrors([]);
    try {
      const out = await callDetailed<{ form: { id: string } }>(slug, "forms", "POST", { name });
      router.push(`${base(slug)}/${siteId}/forms/${out.form.id}`);
    } catch (e) {
      setErrors(errorsOf(e));
      setBusy(false);
    }
  }
  return (
    <>
      <Button variant={primary ? "primary" : "secondary"} icon="plus" className={TAP} onClick={() => setOpen(true)}>New form</Button>
      <Modal open={open} onClose={() => setOpen(false)} title="New form"
        footer={<><Button variant="ghost" className={TAP} onClick={() => setOpen(false)}>Cancel</Button><Button className={TAP} loading={busy} onClick={create}>Create form</Button></>}>
        <form className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); void create(); }}>
          <TextField id="form-name" label="Form name" value={name} maxLength={80} onChange={setName} placeholder="Quote request" hint="Only you see this name." />
          <p className="text-xs text-muted">It starts with name, email and message fields. You can change them next.</p>
          <ErrorList errors={errors} />
        </form>
      </Modal>
    </>
  );
}

/* ───────────── form editor ───────────── */

const TYPE_LABELS: Record<FormFieldDef["type"], string> = {
  text: "Short text", email: "Email", tel: "Phone", textarea: "Long text", select: "Choice list", checkbox: "Checkbox",
};

export interface FormEditorProps {
  slug: string;
  siteId: string;
  canEdit: boolean;
  form: { id: string; name: string; fields: FormFieldDef[]; submitLabel: string; successMessage: string; consentLabel: string | null; addToSegmentId: string | null; campaignId: string | null };
  segments: Array<{ id: string; name: string }>;
  campaigns: Array<{ id: string; name: string }>;
  usedOnCount: number;
}

export function FormEditor({ slug, siteId, canEdit, form, segments, campaigns, usedOnCount }: FormEditorProps) {
  const router = useRouter();
  const [v, setV] = useState({ ...form, consentLabel: form.consentLabel ?? "", addToSegmentId: form.addToSegmentId ?? "", campaignId: form.campaignId ?? "" });
  const [busy, setBusy] = useState<"save" | "delete" | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [confirm, setConfirm] = useState(false);
  const set = (patch: Partial<typeof v>) => setV({ ...v, ...patch });
  const setField = (i: number, patch: Partial<FormFieldDef>) => set({ fields: v.fields.map((f, j) => (j === i ? { ...f, ...patch } : f)) });

  async function save() {
    setBusy("save");
    setErrors([]);
    try {
      await callDetailed(slug, `forms/${form.id}`, "PATCH", {
        name: v.name, fields: v.fields.map((f) => (f.type === "select" ? f : { key: f.key, label: f.label, type: f.type, required: !!f.required })),
        submitLabel: v.submitLabel, successMessage: v.successMessage, consentLabel: v.consentLabel || null,
        addToSegmentId: v.addToSegmentId || null, campaignId: v.campaignId || null,
      });
      toast("Form saved.", { tone: "success" });
      router.refresh();
    } catch (e) {
      setErrors(errorsOf(e));
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    setBusy("delete");
    try {
      await call(slug, `forms/${form.id}`, "DELETE");
      toast("Form deleted.");
      router.push(`${base(slug)}/${siteId}/forms`);
    } catch (e) {
      setErrors(errorsOf(e));
      setConfirm(false);
      setBusy(null);
    }
  }

  return (
    <form className="flex flex-col gap-4" onSubmit={(e) => { e.preventDefault(); void save(); }}>
      <fieldset disabled={!canEdit} className="flex flex-col gap-4">
        <TextField id="f-name" label="Form name" value={v.name} maxLength={80} onChange={(x) => set({ name: x })} />
        <div className="flex flex-col gap-2">
          <h3 className="text-base font-semibold text-fg">Fields</h3>
          <ol className="flex flex-col gap-2">
            {v.fields.map((f, i) => (
              <li key={i} className="flex flex-col gap-2 rounded-[16px] bg-subtle p-4">
                <div className="grid gap-2 @sm/main:grid-cols-[1fr_180px]">
                  <TextField id={`f-${i}-label`} label={`Field ${i + 1} label`} value={f.label} maxLength={120} onChange={(x) => setField(i, { label: x })} />
                  <Field label="Type" htmlFor={`f-${i}-type`}>
                    <Select id={`f-${i}-type`} className={TAP} value={f.type} onChange={(e) => setField(i, { type: e.target.value as FormFieldDef["type"], options: e.target.value === "select" ? f.options ?? ["Option 1", "Option 2"] : undefined })}
                      options={Object.entries(TYPE_LABELS).map(([value, label]) => ({ value, label }))} />
                  </Field>
                </div>
                {f.type === "select" ? (
                  <TextField id={`f-${i}-opts`} label="Choices (one per line)" multiline rows={3} value={(f.options ?? []).join("\n")}
                    onChange={(x) => setField(i, { options: x.split("\n") })} />
                ) : null}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <Switch label="Required" checked={!!f.required} onChange={(c) => setField(i, { required: c })} />
                  <div className="flex gap-1">
                    <Button variant="ghost" icon="arrow-up" aria-label={`Move field ${i + 1} up`} className="min-h-11 min-w-11" disabled={i === 0}
                      onClick={() => { const n = [...v.fields]; [n[i - 1], n[i]] = [n[i]!, n[i - 1]!]; set({ fields: n }); }} />
                    <Button variant="ghost" icon="trash-2" aria-label={`Remove field ${i + 1}`} className="min-h-11 min-w-11" disabled={f.type === "email" && v.fields.filter((x) => x.type === "email").length === 1}
                      onClick={() => set({ fields: v.fields.filter((_, j) => j !== i) })} />
                  </div>
                </div>
              </li>
            ))}
          </ol>
          <Button variant="secondary" icon="plus" className={`self-start ${TAP}`} disabled={v.fields.length >= 20}
            onClick={() => set({ fields: [...v.fields, { key: "", label: "", type: "text", required: false }] })}>Add field</Button>
          <p className="text-xs text-muted">Every form needs an email field so you can reply.</p>
        </div>
        <TextField id="f-consent" label="Permission checkbox (optional)" value={v.consentLabel} maxLength={300} onChange={(x) => set({ consentLabel: x })}
          hint="Visitors tick this to agree to marketing emails. Leave empty to not ask." />
        <TextField id="f-submit" label="Button label" value={v.submitLabel} maxLength={40} onChange={(x) => set({ submitLabel: x })} />
        <TextField id="f-success" label="Thank-you message" multiline rows={2} value={v.successMessage} maxLength={500} onChange={(x) => set({ successMessage: x })} />
        <div className="grid gap-4 @sm/main:grid-cols-2">
          <Field label="Add people to a list" htmlFor="f-seg" hint={segments.length ? undefined : "Create a list in Email to use this."}>
            <Select id="f-seg" className={TAP} value={v.addToSegmentId} onChange={(e) => set({ addToSegmentId: e.target.value })}
              options={[{ value: "", label: "Don't add to a list" }, ...segments.map((s) => ({ value: s.id, label: s.name }))]} />
          </Field>
          <Field label="Campaign" htmlFor="f-camp" hint="Responses count toward this campaign.">
            <Select id="f-camp" className={TAP} value={v.campaignId} onChange={(e) => set({ campaignId: e.target.value })}
              options={[{ value: "", label: "No campaign" }, ...campaigns.map((c) => ({ value: c.id, label: c.name }))]} />
          </Field>
        </div>
      </fieldset>
      <ErrorList errors={errors} />
      {canEdit ? (
        <div className="flex flex-wrap gap-2">
          <Button type="submit" className={TAP} loading={busy === "save"}>Save form</Button>
          <Button variant="ghost" icon="trash-2" className={TAP} onClick={() => setConfirm(true)} disabled={usedOnCount > 0}
            title={usedOnCount > 0 ? "Remove the form from its pages first." : undefined}>Delete form</Button>
        </div>
      ) : null}
      <ConfirmDialog open={confirm} onClose={() => setConfirm(false)} onConfirm={remove} tone="danger" title="Delete this form?"
        description="The form and all its responses are deleted. Contacts it created stay." confirmLabel="Delete form" />
    </form>
  );
}

/* ───────────── site settings ───────────── */

export interface SiteSettingsProps {
  slug: string;
  canEdit: boolean;
  canPublish: boolean;
  site: { id: string; name: string; slug: string; status: string; theme: SiteTheme; nav: Array<{ label: string; href: string }>; footerText: string; noindex: boolean; url: string };
}

const FONTS: Array<{ value: SiteTheme["font"]; label: string }> = [
  { value: "sans", label: "Clean (sans-serif)" }, { value: "serif", label: "Classic (serif)" }, { value: "rounded", label: "Friendly (rounded)" },
];

export function SiteSettings({ slug, canEdit, canPublish, site }: SiteSettingsProps) {
  const router = useRouter();
  const [v, setV] = useState({ name: site.name, slug: site.slug, theme: site.theme, nav: site.nav, footerText: site.footerText, noindex: site.noindex });
  const [busy, setBusy] = useState<"save" | "publish" | "delete" | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [confirm, setConfirm] = useState(false);
  const set = (patch: Partial<typeof v>) => setV({ ...v, ...patch });
  const setTheme = (patch: Partial<SiteTheme>) => set({ theme: { ...v.theme, ...patch } });
  const live = site.status === "published";

  async function save() {
    setBusy("save");
    setErrors([]);
    try {
      await callDetailed(slug, `sites/${site.id}`, "PATCH", { ...v, nav: v.nav.filter((n) => n.label || n.href) });
      toast("Settings saved.", { tone: "success" });
      router.refresh();
    } catch (e) {
      setErrors(errorsOf(e));
    } finally {
      setBusy(null);
    }
  }
  async function togglePublish() {
    setBusy("publish");
    try {
      await call(slug, `sites/${site.id}/${live ? "unpublish" : "publish"}`, "POST");
      toast(live ? "Site taken offline." : "Site is live.", { tone: "success" });
      router.refresh();
    } catch (e) {
      setErrors(errorsOf(e));
    } finally {
      setBusy(null);
    }
  }
  async function remove() {
    setBusy("delete");
    try {
      await call(slug, `sites/${site.id}`, "DELETE");
      toast("Site deleted.");
      router.push(base(slug));
    } catch (e) {
      setErrors(errorsOf(e));
      setConfirm(false);
      setBusy(null);
    }
  }

  const color = (key: "primary" | "text" | "background", label: string) => (
    <Field label={label} htmlFor={`t-${key}`}>
      <div className="flex items-center gap-2">
        <input id={`t-${key}`} type="color" value={v.theme[key]} onChange={(e) => setTheme({ [key]: e.target.value })}
          className="h-10 w-14 shrink-0 cursor-pointer rounded-md border border-control bg-surface p-1 max-lg:h-11" />
        <Input aria-label={`${label} code`} className={TAP} value={v.theme[key]} maxLength={7} onChange={(e) => setTheme({ [key]: e.target.value })} />
      </div>
    </Field>
  );

  return (
    <div className="flex flex-col gap-6 rounded-lg bg-surface p-5 shadow-card @lg/main:p-6">
      <form className="flex flex-col gap-6" onSubmit={(e) => { e.preventDefault(); void save(); }}>
        <fieldset disabled={!canEdit} className="flex flex-col gap-4">
          <h2 className="font-display text-xl font-medium text-fg">Basics</h2>
          <TextField id="s-name" label="Site name" value={v.name} maxLength={80} onChange={(x) => set({ name: x })} />
          <TextField id="s-slug" label="Web address" value={v.slug} maxLength={40} onChange={(x) => set({ slug: x.toLowerCase() })}
            hint={live && v.slug !== site.slug ? "Changing the address breaks links people already have." : site.url} />
        </fieldset>
        <fieldset disabled={!canEdit} className="flex flex-col gap-4">
          <h2 className="font-display text-xl font-medium text-fg">Look</h2>
          <div className="grid gap-4 @sm/main:grid-cols-3">
            {color("primary", "Main color")}
            {color("text", "Text color")}
            {color("background", "Background")}
          </div>
          <div className="grid gap-4 @sm/main:grid-cols-2">
            <Field label="Font" htmlFor="t-font">
              <Select id="t-font" className={TAP} value={v.theme.font} onChange={(e) => setTheme({ font: e.target.value as SiteTheme["font"] })} options={FONTS} />
            </Field>
            <Field label="Corners" htmlFor="t-radius">
              <Select id="t-radius" className={TAP} value={String(v.theme.radius)} onChange={(e) => setTheme({ radius: Number(e.target.value) })}
                options={[{ value: "0", label: "Square" }, { value: "6", label: "Slightly rounded" }, { value: "10", label: "Rounded" }, { value: "20", label: "Very rounded" }]} />
            </Field>
          </div>
        </fieldset>
        <fieldset disabled={!canEdit} className="flex flex-col gap-3">
          <h2 className="font-display text-xl font-medium text-fg">Menu</h2>
          <p className="text-xs text-muted">Links at the top of regular pages. Use a page address like /about, or a full web address.</p>
          {v.nav.map((n, i) => (
            <div key={i} className="grid items-end gap-2 @sm/main:grid-cols-[1fr_1fr_auto]">
              <TextField id={`n-${i}-label`} label={`Link ${i + 1} label`} value={n.label} maxLength={40} onChange={(x) => set({ nav: v.nav.map((m, j) => (j === i ? { ...m, label: x } : m)) })} />
              <TextField id={`n-${i}-href`} label={`Link ${i + 1} goes to`} value={n.href} onChange={(x) => set({ nav: v.nav.map((m, j) => (j === i ? { ...m, href: x } : m)) })} />
              <Button variant="ghost" icon="trash-2" aria-label={`Remove link ${i + 1}`} className="min-h-11 min-w-11" onClick={() => set({ nav: v.nav.filter((_, j) => j !== i) })} />
            </div>
          ))}
          {v.nav.length < 8 ? <Button variant="secondary" icon="plus" className={`self-start ${TAP}`} onClick={() => set({ nav: [...v.nav, { label: "", href: "/" }] })}>Add link</Button> : null}
        </fieldset>
        <fieldset disabled={!canEdit} className="flex flex-col gap-4">
          <h2 className="font-display text-xl font-medium text-fg">Footer and search</h2>
          <TextField id="s-footer" label="Footer text" multiline rows={2} value={v.footerText} maxLength={300} onChange={(x) => set({ footerText: x })} placeholder="© Maple Street Bakery · 12 Maple St, Springfield" />
          <Switch label="Hide from search engines" checked={v.noindex} onChange={(c) => set({ noindex: c })} />
          <p className="-mt-2 text-xs text-muted">Keep this on while you test. Turn it off when you want people to find the site on Google.</p>
        </fieldset>
        <ErrorList errors={errors} />
        {canEdit ? <Button type="submit" className={`self-start ${TAP}`} loading={busy === "save"}>Save settings</Button> : null}
      </form>
      {canPublish ? (
        <div className="flex flex-col gap-3 border-t border-border pt-4">
          <h2 className="font-display text-xl font-medium text-fg">Publishing</h2>
          <p className="text-sm text-muted">{live ? "The site is live. Taking it offline hides every page." : "The site is offline. Publishing a page puts it live, or turn it on here."}</p>
          <div className="flex flex-wrap gap-2">
            <Button variant="secondary" className={TAP} loading={busy === "publish"} onClick={togglePublish}>{live ? "Take site offline" : "Put site live"}</Button>
            <Button variant="ghost" icon="trash-2" className={TAP} onClick={() => setConfirm(true)}>Delete site</Button>
          </div>
        </div>
      ) : null}
      <ConfirmDialog open={confirm} onClose={() => setConfirm(false)} onConfirm={remove} tone="danger" title="Delete this site?"
        description="All its pages are deleted and go offline. Forms and their responses stay." confirmLabel="Delete site" />
    </div>
  );
}
