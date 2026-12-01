"use client";
/** Page editor: ordered block list + per-block properties (left), live preview (right), title/SEO/publish (top). */
import { useEffect, useMemo, useRef, useState } from "react";
import { useRouter } from "next/navigation";
import { Badge, Button, ConfirmDialog, Field, Icon, Modal, Select, toast } from "@one/ui";
import { PAGE_BLOCK_TYPES, defaultPageBlock, moveBlock, validatePageBlocks, type FormFieldDef, type PageBlock, type PageBlockType } from "../../domain/blocks.ts";
import { renderPage, type SiteTheme } from "../../domain/render.ts";
import { normalizePath } from "../../domain/sites.ts";
import { unfinishedBlocks } from "../logic.ts";
import { ApiError, ErrorList, ImageField, TAP, TextField, call, callDetailed, errorsOf } from "./shared.tsx";

export interface EditorForm { id: string; name: string; fields: FormFieldDef[]; submitLabel: string; consentLabel: string | null }
export interface EditorProps {
  slug: string;
  canPublish: boolean;
  site: { id: string; name: string; slug: string; status: string; theme: SiteTheme; nav: Array<{ label: string; href: string }>; footerText: string; noindex: boolean; url: string };
  page: { id: string; title: string; metaDescription: string | null; path: string; kind: "page" | "landing"; campaignId: string | null; status: string; draftBlocks: PageBlock[]; url: string; hasUnpublishedChanges: boolean };
  forms: EditorForm[];
  campaigns: Array<{ id: string; name: string }>;
  stats: { visits: number; submissions: number };
  formsHref: string;
}

const LABELS: Record<PageBlockType, { label: string; hint: string; icon: string }> = {
  hero: { label: "Hero", hint: "Main heading, short pitch and a button", icon: "star" },
  text: { label: "Text", hint: "A heading and a few paragraphs", icon: "file-text" },
  image: { label: "Image", hint: "A picture with a caption", icon: "image" },
  features: { label: "Features", hint: "Two to six short selling points", icon: "layout-grid" },
  cta: { label: "Call to action", hint: "A short nudge with a button", icon: "arrow-right" },
  form: { label: "Form", hint: "Collect names and emails", icon: "clipboard-list" },
  faq: { label: "Questions", hint: "Questions and answers", icon: "circle-help" },
};

function summary(b: PageBlock, forms: EditorForm[]): string {
  switch (b.type) {
    case "hero": return b.heading;
    case "text": return b.heading || b.body.slice(0, 60);
    case "image": return b.alt || (b.url ? "Image" : "No image yet");
    case "features": return b.heading || `${b.items.length} items`;
    case "cta": return b.heading;
    case "form": return forms.find((f) => f.id === b.formId)?.name ?? "Choose a form";
    case "faq": return b.heading || `${b.items.length} questions`;
  }
}

export function PageEditor(props: EditorProps) {
  const { slug, site, forms, campaigns, canPublish } = props;
  const router = useRouter();
  const [blocks, setBlocks] = useState<PageBlock[]>(props.page.draftBlocks);
  const [meta, setMeta] = useState({ title: props.page.title, metaDescription: props.page.metaDescription ?? "", path: props.page.path, kind: props.page.kind, campaignId: props.page.campaignId ?? "" });
  const [status, setStatus] = useState({ status: props.page.status, changes: props.page.hasUnpublishedChanges, siteStatus: site.status });
  const [open, setOpen] = useState<number | null>(null);
  const [dirty, setDirty] = useState(false);
  const [busy, setBusy] = useState<"save" | "publish" | "unpublish" | "delete" | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [warnings, setWarnings] = useState<string[]>([]);
  const [seoOpen, setSeoOpen] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [addType, setAddType] = useState<PageBlockType>("text");
  const [device, setDevice] = useState<"desktop" | "mobile">("desktop");

  useEffect(() => {
    const warn = (e: BeforeUnloadEvent) => { if (dirty) e.preventDefault(); };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [dirty]);

  const edit = (next: PageBlock[]) => { setBlocks(next); setDirty(true); };
  const update = (i: number, patch: Partial<PageBlock>) => edit(blocks.map((b, j) => (j === i ? ({ ...b, ...patch } as PageBlock) : b)));
  const setM = (patch: Partial<typeof meta>) => { setMeta({ ...meta, ...patch }); setDirty(true); };

  const html = useMemo(() => renderPage({
    site: { name: site.name, slug: site.slug, theme: site.theme, nav: site.nav, footerText: site.footerText },
    page: { title: meta.title, metaDescription: meta.metaDescription, kind: meta.kind, path: meta.path },
    blocks,
    forms: Object.fromEntries(forms.map((f) => [f.id, { id: f.id, fields: f.fields, submitLabel: f.submitLabel, consentLabel: f.consentLabel }])),
    submitUrl: "#",
    canonicalUrl: props.page.url,
    noindex: true,
    homeHref: "#",
  }), [blocks, meta, forms, site, props.page.url]);

  const payload = () => ({ title: meta.title, metaDescription: meta.metaDescription || null, path: meta.path, kind: meta.kind, campaignId: meta.campaignId || null, blocks });

  async function save(quiet = false): Promise<boolean> {
    const local = validatePageBlocks(blocks);
    if (!meta.title.trim()) local.unshift("Add a page title.");
    if (normalizePath(meta.path) === null) local.unshift("The page address can use lowercase letters, digits and hyphens, like /spring-offer.");
    if (local.length) { setErrors(local); return false; }
    setBusy("save");
    setErrors([]);
    try {
      const out = await callDetailed<{ page: { path: string; status: string; hasUnpublishedChanges: boolean } }>(slug, `pages/${props.page.id}`, "PATCH", payload());
      setMeta((m) => ({ ...m, path: out.page.path }));
      setStatus((s) => ({ ...s, status: out.page.status, changes: out.page.hasUnpublishedChanges }));
      setDirty(false);
      if (!quiet) toast("Draft saved.", { tone: "success" });
      return true;
    } catch (e) {
      setErrors(errorsOf(e));
      return false;
    } finally {
      setBusy(null);
    }
  }

  async function publish() {
    if (dirty && !(await save(true))) return;
    setBusy("publish");
    setErrors([]);
    setWarnings([]);
    try {
      const out = await callDetailed<{ warnings: string[]; siteLive: boolean; sitePublishedNow: boolean }>(slug, `pages/${props.page.id}/publish`, "POST");
      setStatus({ status: "published", changes: false, siteStatus: out.siteLive ? "published" : status.siteStatus });
      setWarnings(out.warnings);
      toast(out.siteLive ? "Page published. It is live now." : "Page published. Publish the site in Settings to make it live.", { tone: "success" });
      router.refresh();
    } catch (e) {
      setErrors(errorsOf(e));
      if (e instanceof ApiError) setWarnings(e.warnings);
    } finally {
      setBusy(null);
    }
  }

  async function unpublish() {
    setBusy("unpublish");
    try {
      await call(slug, `pages/${props.page.id}/unpublish`, "POST");
      setStatus((s) => ({ ...s, status: "unpublished", changes: false }));
      toast("Page taken offline.");
    } catch (e) {
      setErrors(errorsOf(e));
    } finally {
      setBusy(null);
    }
  }

  async function remove() {
    setBusy("delete");
    try {
      await call(slug, `pages/${props.page.id}`, "DELETE");
      setDirty(false);
      toast("Page deleted.");
      router.push(`/w/${slug}/marketing/sites/${site.id}`);
    } catch (e) {
      setErrors(errorsOf(e));
      setConfirmDelete(false);
    } finally {
      setBusy(null);
    }
  }

  const live = status.status === "published" && status.siteStatus === "published";
  const unfinished = useMemo(() => new Set(unfinishedBlocks(blocks).map((u) => u.index - 1)), [blocks]);
  const badge = status.status === "published"
    ? status.changes || dirty ? <Badge tone="warning">Live, with unpublished changes</Badge> : live ? <Badge tone="success">Live</Badge> : <Badge tone="warning">Published, site offline</Badge>
    : status.status === "unpublished" ? <Badge>Offline</Badge> : <Badge>Draft</Badge>;

  return (
    <div className="flex flex-col gap-4">
      {/* top bar */}
      <div className="flex flex-col gap-3 px-1 pt-1 @md/main:flex-row @md/main:items-end @md/main:justify-between">
        <div className="min-w-0">
          <nav aria-label="Breadcrumb" className="mb-2 flex flex-wrap items-center gap-1.5 text-[13px] font-medium text-muted">
            <a className="inline-flex items-center hover:text-fg max-lg:min-h-11" href={`/w/${slug}/marketing/sites`}>Website</a><Icon name="chevron-right" size={14} className="shrink-0 text-faint" /><a className="inline-flex items-center hover:text-fg max-lg:min-h-11" href={`/w/${slug}/marketing/sites/${site.id}`}>{site.name}</a>
          </nav>
          <h1 className="truncate font-display text-[26px] font-medium leading-[31px] tracking-[-0.025em] text-fg @md/main:text-[32px] @md/main:leading-[38px]">{meta.title || "Untitled page"}</h1>
          <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted">
            {badge}
            <span>{meta.kind === "landing" ? "Landing page" : "Page"} · {meta.path} · {props.stats.visits} visits · {props.stats.submissions} responses (30 days)</span>
            {live ? <a href={props.page.url} target="_blank" rel="noopener" className="inline-flex items-center gap-1 text-accent hover:underline">View live page <Icon name="external-link" size={12} /></a> : null}
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="ghost" icon="settings" className={TAP} onClick={() => setSeoOpen(true)}>Page details</Button>
          <Button variant="secondary" className={TAP} loading={busy === "save"} disabled={!!busy && busy !== "save"} onClick={() => save()}>Save draft</Button>
          {canPublish ? (
            <Button className={TAP} loading={busy === "publish"} disabled={!!busy && busy !== "publish"} onClick={publish}>Publish</Button>
          ) : (
            <span className="text-xs text-muted">An admin can publish this page.</span>
          )}
        </div>
      </div>
      <ErrorList errors={errors} />
      {unfinished.size && !errors.length ? (
        <div className="flex items-start gap-3 rounded-[16px] bg-warning-soft py-3 pl-4 pr-3 text-sm text-fg" role="status">
          <Icon name="circle-alert" size={16} className="mt-0.5 shrink-0 text-warning" />
          <span>{unfinished.size === 1 ? "1 block still has" : `${unfinished.size} blocks still have`} example text (marked &ldquo;Finish this text&rdquo;). Replace it with your own words, or remove the block, before you publish.</span>
        </div>
      ) : null}
      {warnings.length ? (
        <div className="rounded-[16px] bg-warning-soft py-3 pl-4 pr-3 text-sm text-warning" role="status">
          <p className="font-medium">Published. A few suggestions:</p>
          <ul className="list-disc pl-5">{warnings.map((w, i) => <li key={i}>{w}</li>)}</ul>
        </div>
      ) : null}

      <div className="grid gap-4 @lg/main:grid-cols-[minmax(320px,420px)_1fr]">
        {/* block list */}
        <section aria-label="Blocks" className="flex min-w-0 flex-col gap-2">
          <ol className="flex flex-col gap-2">
            {blocks.map((b, i) => (
              <li key={i} className="rounded-[16px] bg-surface shadow-card">
                <div className="flex items-center gap-1 pl-4 pr-1">
                  <button type="button" className="flex min-h-11 min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-0.5 py-2 text-left" aria-expanded={open === i} onClick={() => setOpen(open === i ? null : i)}>
                    <Icon name={LABELS[b.type].icon} size={16} className="shrink-0 text-muted" />
                    <span className="shrink-0 text-sm font-semibold text-fg">{LABELS[b.type].label}</span>
                    {unfinished.has(i) ? <Badge tone="warning">Finish this text</Badge> : null}
                    <span className="min-w-0 basis-full truncate pl-6 text-xs text-muted empty:hidden">{summary(b, forms)}</span>
                  </button>
                  <Button variant="ghost" icon="arrow-up" aria-label={`Move ${LABELS[b.type].label} block up`} className="min-h-11 min-w-11" disabled={i === 0} onClick={() => { edit(moveBlock(blocks, i, i - 1)); setOpen(open === i ? i - 1 : open); }} />
                  <Button variant="ghost" icon="arrow-down" aria-label={`Move ${LABELS[b.type].label} block down`} className="min-h-11 min-w-11" disabled={i === blocks.length - 1} onClick={() => { edit(moveBlock(blocks, i, i + 1)); setOpen(open === i ? i + 1 : open); }} />
                  <Button variant="ghost" icon="trash-2" aria-label={`Remove ${LABELS[b.type].label} block`} className="min-h-11 min-w-11" onClick={() => { edit(blocks.filter((_, j) => j !== i)); setOpen(null); }} />
                </div>
                {open === i ? (
                  <div className="flex flex-col gap-3 border-t border-border p-4">
                    <BlockForm block={b} index={i} slug={slug} forms={forms} formsHref={props.formsHref} onChange={(patch) => update(i, patch)} />
                  </div>
                ) : null}
              </li>
            ))}
          </ol>
          {blocks.length === 0 ? <p className="rounded-lg bg-subtle px-6 py-14 text-center text-sm text-muted">This page is empty. Add a block to start.</p> : null}
          <div className="flex items-end gap-2">
            <div className="flex-1">
              <Field label="Add a block" htmlFor="add-block">
                <Select id="add-block" className={TAP} value={addType} onChange={(e) => setAddType(e.target.value as PageBlockType)}
                  options={PAGE_BLOCK_TYPES.map((t) => ({ value: t, label: `${LABELS[t].label}: ${LABELS[t].hint}` }))} />
              </Field>
            </div>
            <Button variant="secondary" icon="plus" className={TAP} onClick={() => {
              const b = defaultPageBlock(addType);
              if (b.type === "form" && forms.length === 1) b.formId = forms[0]!.id;
              edit([...blocks, b]);
              setOpen(blocks.length);
            }}>Add</Button>
          </div>
        </section>

        {/* preview */}
        <section aria-label="Preview" className="flex min-w-0 flex-col gap-2">
          <div className="flex items-center justify-between gap-2">
            <h2 className="px-1 font-display text-xl font-medium text-fg">Preview</h2>
            <div className="inline-flex gap-1 rounded-full bg-surface p-1 shadow-card" role="group" aria-label="Preview size">
              {(["desktop", "mobile"] as const).map((d) => (
                <button key={d} type="button" aria-pressed={device === d} onClick={() => setDevice(d)}
                  className={`inline-flex h-9 items-center gap-1.5 rounded-full px-3.5 text-sm font-semibold max-lg:h-11 ${device === d ? "bg-ink text-ink-fg" : "text-muted hover:bg-subtle hover:text-fg"}`}>
                  <Icon name={d === "desktop" ? "layout-dashboard" : "smartphone"} size={14} />{d === "desktop" ? "Desktop" : "Mobile"}
                </button>
              ))}
            </div>
          </div>
          <Preview html={html} device={device} />
        </section>
      </div>

      {(canPublish && status.status === "published") || meta.path !== "/" ? (
        <div className="flex flex-wrap gap-2 border-t border-border pt-4">
          {canPublish && status.status === "published" ? <Button variant="secondary" className={TAP} loading={busy === "unpublish"} onClick={unpublish}>Take page offline</Button> : null}
          {meta.path !== "/" ? <Button variant="ghost" icon="trash-2" className={TAP} onClick={() => setConfirmDelete(true)}>Delete page</Button> : null}
        </div>
      ) : null}

      <Modal open={seoOpen} onClose={() => setSeoOpen(false)} title="Page details" footer={<Button className={TAP} onClick={() => setSeoOpen(false)}>Done</Button>}>
        <div className="flex flex-col gap-4">
          <TextField id="seo-title" label="Page title" value={meta.title} maxLength={120} onChange={(v) => setM({ title: v })} hint={`Shown in search results and browser tabs. ${meta.title.length}/60 is ideal.`} />
          <TextField id="seo-desc" label="Description" multiline value={meta.metaDescription} maxLength={300} onChange={(v) => setM({ metaDescription: v })} hint={`Shown under the title in search results. ${meta.metaDescription.length}/160.`} />
          <TextField id="seo-path" label="Page address" value={meta.path} onChange={(v) => setM({ path: v })}
            error={normalizePath(meta.path) === null ? "Use lowercase letters, digits and hyphens, like /spring-offer." : undefined}
            hint={meta.path === "/" ? "This is the home page of the site." : `${site.url}${normalizePath(meta.path) ?? ""}`} />
          <Field label="Page type" htmlFor="seo-kind" hint="Landing pages hide the site menu so visitors focus on one action.">
            <Select id="seo-kind" className={TAP} value={meta.kind} onChange={(e) => setM({ kind: e.target.value as "page" | "landing" })}
              options={[{ value: "page", label: "Page (with site menu)" }, { value: "landing", label: "Landing page (no menu)" }]} />
          </Field>
          <Field label="Campaign" htmlFor="seo-campaign" hint="Visits and responses on this page count toward the campaign.">
            <Select id="seo-campaign" className={TAP} value={meta.campaignId} onChange={(e) => setM({ campaignId: e.target.value })}
              options={[{ value: "", label: "No campaign" }, ...campaigns.map((c) => ({ value: c.id, label: c.name }))]} />
          </Field>
          <p className="text-xs text-muted">Changes here are saved with Save draft.</p>
        </div>
      </Modal>
      <ConfirmDialog open={confirmDelete} onClose={() => setConfirmDelete(false)} onConfirm={remove} tone="danger" title="Delete this page?"
        description="The page and its draft are removed. Responses already received stay with their form." confirmLabel="Delete page" />
    </div>
  );
}

/** Sandboxed preview, scaled so the desktop view really renders at desktop width. */
function Preview({ html, device }: { html: string; device: "desktop" | "mobile" }) {
  const box = useRef<HTMLDivElement>(null);
  const [w, setW] = useState(0);
  useEffect(() => {
    const el = box.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setW(el.clientWidth));
    ro.observe(el);
    setW(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  const frameW = device === "desktop" ? 1280 : 390;
  const scale = w ? Math.min(1, w / frameW) : 1;
  const height = 720;
  return (
    <div ref={box} className="overflow-hidden rounded-lg bg-surface shadow-card" style={{ height: height * (device === "desktop" ? 1 : 1) }}>
      <div className="mx-auto" style={{ width: frameW * scale, height }}>
        <iframe title="Page preview" sandbox="" srcDoc={html}
          style={{ width: frameW, height: height / scale, transform: `scale(${scale})`, transformOrigin: "0 0", border: 0, background: "#fff", display: "block" }} />
      </div>
    </div>
  );
}

function ItemList<T extends Record<string, string>>({ items, onChange, fields, max, addLabel, idPrefix, blank }: {
  items: T[]; onChange: (items: T[]) => void; fields: Array<{ key: keyof T & string; label: string; multiline?: boolean }>; max: number; addLabel: string; idPrefix: string; blank: T;
}) {
  return (
    <div className="flex flex-col gap-3">
      {items.map((it, j) => (
        <div key={j} className="flex flex-col gap-2 rounded-[16px] bg-subtle p-3">
          {fields.map((f) => (
            <TextField key={f.key} id={`${idPrefix}-${j}-${f.key}`} label={`${f.label} ${j + 1}`} value={it[f.key] ?? ""} multiline={f.multiline}
              onChange={(v) => onChange(items.map((x, k) => (k === j ? { ...x, [f.key]: v } : x)))} />
          ))}
          {items.length > 1 ? <Button variant="ghost" size="sm" className={`self-start ${TAP}`} onClick={() => onChange(items.filter((_, k) => k !== j))}>Remove</Button> : null}
        </div>
      ))}
      {items.length < max ? <Button variant="secondary" icon="plus" className={`self-start ${TAP}`} onClick={() => onChange([...items, { ...blank }])}>{addLabel}</Button> : null}
    </div>
  );
}

function BlockForm({ block: b, index, slug, forms, formsHref, onChange }: { block: PageBlock; index: number; slug: string; forms: EditorForm[]; formsHref: string; onChange: (p: Partial<PageBlock>) => void }) {
  const id = (k: string) => `b${index}-${k}`;
  const set = (patch: Record<string, unknown>) => onChange(patch as Partial<PageBlock>);
  switch (b.type) {
    case "hero":
      return (
        <>
          <TextField id={id("heading")} label="Heading" value={b.heading} maxLength={120} onChange={(v) => set({ heading: v })} hint="5-10 words work best." />
          <TextField id={id("sub")} label="Short pitch" multiline rows={2} value={b.subheading ?? ""} maxLength={300} onChange={(v) => set({ subheading: v })} />
          <TextField id={id("cta")} label="Button label" value={b.ctaLabel ?? ""} maxLength={40} onChange={(v) => set({ ctaLabel: v })} hint="Leave empty for no button." />
          <TextField id={id("href")} label="Button link" value={b.ctaHref ?? ""} onChange={(v) => set({ ctaHref: v })} hint="#form jumps to the form on this page; /about opens another page." />
          <ImageField id={id("img")} slug={slug} label="Image (optional)" value={b.imageUrl ?? ""} onChange={(v) => set({ imageUrl: v || undefined })} />
          {b.imageUrl ? <TextField id={id("alt")} label="Image description" value={b.imageAlt ?? ""} maxLength={200} onChange={(v) => set({ imageAlt: v })} hint="What the picture shows, for people who can't see it." /> : null}
        </>
      );
    case "text":
      return (
        <>
          <TextField id={id("heading")} label="Heading" value={b.heading ?? ""} maxLength={120} onChange={(v) => set({ heading: v })} />
          <TextField id={id("body")} label="Text" multiline rows={6} value={b.body} onChange={(v) => set({ body: v })} hint="Leave a blank line between paragraphs." />
        </>
      );
    case "image":
      return (
        <>
          <ImageField id={id("url")} slug={slug} label="Image" value={b.url} onChange={(v) => set({ url: v })} />
          <TextField id={id("alt")} label="Image description" value={b.alt} maxLength={200} onChange={(v) => set({ alt: v })} hint="What the picture shows, for people who can't see it." />
          <TextField id={id("cap")} label="Caption (optional)" value={b.caption ?? ""} maxLength={300} onChange={(v) => set({ caption: v })} />
        </>
      );
    case "features":
      return (
        <>
          <TextField id={id("heading")} label="Heading" value={b.heading ?? ""} maxLength={120} onChange={(v) => set({ heading: v })} />
          <ItemList idPrefix={id("it")} items={b.items} max={6} addLabel="Add item" blank={{ title: "", body: "" }} onChange={(items) => set({ items })}
            fields={[{ key: "title", label: "Title" }, { key: "body", label: "Text", multiline: true }]} />
        </>
      );
    case "cta":
      return (
        <>
          <TextField id={id("heading")} label="Heading" value={b.heading} maxLength={120} onChange={(v) => set({ heading: v })} />
          <TextField id={id("body")} label="Text (optional)" multiline rows={2} value={b.body ?? ""} maxLength={600} onChange={(v) => set({ body: v })} />
          <TextField id={id("label")} label="Button label" value={b.label} maxLength={40} onChange={(v) => set({ label: v })} />
          <TextField id={id("href")} label="Button link" value={b.href} onChange={(v) => set({ href: v })} hint="#form, /another-page or https://..." />
        </>
      );
    case "form":
      return (
        <>
          <Field label="Form" htmlFor={id("form")} hint={forms.length ? undefined : "You have no forms yet."}>
            <Select id={id("form")} className={TAP} value={b.formId} onChange={(e) => set({ formId: e.target.value })}
              options={[{ value: "", label: "Choose a form" }, ...forms.map((f) => ({ value: f.id, label: f.name }))]} />
          </Field>
          <a href={formsHref} className="text-sm text-accent hover:underline">Create or edit forms</a>
          <TextField id={id("heading")} label="Heading" value={b.heading ?? ""} maxLength={120} onChange={(v) => set({ heading: v })} />
        </>
      );
    case "faq":
      return (
        <>
          <TextField id={id("heading")} label="Heading" value={b.heading ?? ""} maxLength={120} onChange={(v) => set({ heading: v })} />
          <ItemList idPrefix={id("q")} items={b.items} max={20} addLabel="Add question" blank={{ q: "", a: "" }} onChange={(items) => set({ items })}
            fields={[{ key: "q", label: "Question" }, { key: "a", label: "Answer", multiline: true }]} />
        </>
      );
  }
}
