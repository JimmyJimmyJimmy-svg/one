import { requireActor, hasPermission, admin } from "@/lib/one";
import { Card, Field, Input, PageHeader, Select, Textarea, AI_COMING_TEXT } from "@one/ui";
import { ActionForm } from "@/lib/ActionForm";
import { renameWorkspaceAction } from "@/app/actions";
import { saveBusinessProfileAction, uploadLogoAction, removeLogoAction } from "@/app/settings-actions";
import { LogoInput } from "./_components/LogoInput";

export const metadata = { title: "Settings" };

const LABELS: Record<admin.ProfileKey, string> = {
  legal_name: "Legal business name",
  postal_address: "Postal address",
  country: "Country",
  timezone: "Time zone",
  currency: "Currency",
  default_from_name: "Email sender name",
  reply_to: "Reply-to email",
  brand_voice: "Brand voice",
};

function ReadOnly({ label, value }: { label: string; value: string }) {
  return (
    <div className="min-w-0">
      <dt className="text-xs text-muted">{label}</dt>
      <dd className="mt-0.5 whitespace-pre-line break-words">{value || <span className="text-faint">Not set</span>}</dd>
    </div>
  );
}

export default async function General({ params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  const actor = await requireActor(ws);
  const canEdit = hasPermission(actor.permissions, "core.workspace.manage");
  const profile = await admin.businessSettings(actor);
  const v = profile.values;
  const zones = admin.timeZones();
  return (
    <div className="max-w-3xl space-y-6">
      <PageHeader title="General" description="Your workspace name, address and business details." />
      <Card title="Workspace">
        {canEdit ? (
          <ActionForm action={renameWorkspaceAction.bind(null, ws)} submitLabel="Save">
            <Field label="Name" htmlFor="name"><Input id="name" name="name" defaultValue={actor.workspace.name} required /></Field>
            <Field label="Address" hint="The address can't be changed yet."><Input value={`/w/${ws}`} readOnly disabled /></Field>
          </ActionForm>
        ) : (
          <p className="text-muted">{actor.workspace.name} · /w/{ws}</p>
        )}
      </Card>

      <Card title="Business profile" description="Used on invoices, in email footers and wherever your apps show your business.">
        {profile.canEdit ? (
          <ActionForm action={saveBusinessProfileAction.bind(null, ws)} submitLabel="Save profile" className="grid gap-4 @sm/main:grid-cols-2 [&>button]:justify-self-start @sm/main:[&>p]:col-span-2">
            <Field label={LABELS.legal_name} htmlFor="legal_name"><Input name="legal_name" defaultValue={v.legal_name} maxLength={200} autoComplete="organization" /></Field>
            <Field label={LABELS.country} htmlFor="country"><Input name="country" defaultValue={v.country} maxLength={100} autoComplete="country-name" /></Field>
            <div className="@sm/main:col-span-2">
              <Field label={LABELS.postal_address} htmlFor="postal_address" hint="Shown in email footers and on invoices.">
                <Textarea name="postal_address" defaultValue={v.postal_address} rows={3} maxLength={500} />
              </Field>
            </div>
            <Field label={LABELS.timezone} htmlFor="timezone">
              <Select name="timezone" defaultValue={v.timezone || "UTC"} options={zones.map((z) => ({ value: z, label: z.replace(/_/g, " ") }))} />
            </Field>
            <Field label={LABELS.currency} htmlFor="currency" hint="3-letter code, like USD or EUR.">
              <Input name="currency" defaultValue={v.currency || "USD"} maxLength={3} pattern="[A-Za-z]{3}" title="3 letters, like USD" className="uppercase" autoCapitalize="characters" />
            </Field>
            <Field label={LABELS.default_from_name} htmlFor="default_from_name" hint="The name people see on emails you send.">
              <Input name="default_from_name" defaultValue={v.default_from_name} maxLength={60} placeholder={actor.workspace.name} />
            </Field>
            <Field label={LABELS.reply_to} htmlFor="reply_to" hint="Where replies to your emails go.">
              <Input name="reply_to" type="email" defaultValue={v.reply_to} maxLength={254} placeholder="hello@example.com" />
            </Field>
            <div className="@sm/main:col-span-2">
              <Field label={LABELS.brand_voice} htmlFor="brand_voice" hint="A few lines on how your business sounds. Helps when drafting messages.">
                <Textarea name="brand_voice" defaultValue={v.brand_voice} rows={3} maxLength={2000} />
              </Field>
            </div>
          </ActionForm>
        ) : (
          <dl className="grid gap-4 @sm/main:grid-cols-2">
            {admin.PROFILE_KEYS.map((k) => (
              <ReadOnly key={k} label={LABELS[k]} value={k === "timezone" ? v[k] || "UTC" : k === "currency" ? v[k] || "USD" : v[k]} />
            ))}
          </dl>
        )}
      </Card>

      <Card title="Logo" description="PNG, JPEG or WebP, up to 1 MB.">
        <div className="flex flex-col gap-4 @sm/main:flex-row @sm/main:items-start">
          <div className="grid h-24 w-24 shrink-0 place-items-center overflow-hidden rounded-[16px] bg-subtle">
            {profile.logo ? (
              // eslint-disable-next-line @next/next/no-img-element
              <img src={profile.logo.dataUrl} alt="Business logo" className="max-h-full max-w-full object-contain" />
            ) : (
              <span className="text-xs text-faint">No logo</span>
            )}
          </div>
          {profile.canEdit ? (
            <div className="min-w-0 flex-1 space-y-3">
              <ActionForm action={uploadLogoAction.bind(null, ws)} submitLabel={profile.logo ? "Replace logo" : "Upload logo"} variant="secondary" resetOnSuccess>
                <Field label="Image" htmlFor="logo"><LogoInput maxBytes={admin.LOGO_MAX_BYTES} /></Field>
              </ActionForm>
              {profile.logo ? (
                <ActionForm action={removeLogoAction.bind(null, ws)} submitLabel="Remove logo" variant="danger" />
              ) : null}
            </div>
          ) : null}
        </div>
      </Card>

      <Card title="Plan" description={`Every app is free. ${AI_COMING_TEXT}`}>
        <p>{actor.workspace.plan === "pro" ? "Pro" : "Free"}</p>
      </Card>
    </div>
  );
}
