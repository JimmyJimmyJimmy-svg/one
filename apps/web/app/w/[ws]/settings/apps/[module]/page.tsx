import { notFound } from "next/navigation";
import { requireActor, admin } from "@/lib/one";
import { Card, EmptyState, Field, Input, PageHeader, Select, Switch, Textarea } from "@one/ui";
import { ActionForm } from "@/lib/ActionForm";
import { saveModuleSettingsAction } from "@/app/settings-actions";

export const metadata = { title: "App settings" };

function display(s: admin.ModuleSettingView): string {
  if (s.def.type === "secret") return s.isSet ? "Set" : "Not set";
  if (s.value === null || s.value === "") return "Not set";
  if (s.def.type === "boolean") return s.value ? "On" : "Off";
  if (s.def.type === "select") return s.def.options?.find((o) => o.value === s.value)?.label ?? String(s.value);
  return String(s.value);
}

function Control({ s }: { s: admin.ModuleSettingView }) {
  const name = `s_${s.def.key}`;
  const id = `set-${s.def.key}`;
  const hint = s.def.description;
  switch (s.def.type) {
    case "boolean":
      return (
        <div className="space-y-1">
          <Switch name={name} defaultChecked={!!s.value} label={s.def.label} />
          {hint ? <p className="text-xs text-muted">{hint}</p> : null}
        </div>
      );
    case "secret":
      return (
        <div className="space-y-2">
          <Field label={`${s.def.label} (${s.isSet ? "set" : "not set"})`} htmlFor={id} hint={hint}>
            <Input name={name} type="password" autoComplete="off" spellCheck={false} placeholder={s.isSet ? "Leave blank to keep the saved value" : "Paste the value"} />
          </Field>
          {s.isSet ? (
            <label className="flex items-center gap-2 text-sm"><input type="checkbox" name={`clear_${s.def.key}`} /> Remove the saved value</label>
          ) : null}
        </div>
      );
    case "text":
      return <Field label={s.def.label} htmlFor={id} hint={hint}><Textarea name={name} defaultValue={s.value === null ? "" : String(s.value)} rows={3} /></Field>;
    case "number":
      return <Field label={s.def.label} htmlFor={id} hint={hint}><Input name={name} type="number" step="any" inputMode="decimal" defaultValue={s.value === null ? "" : String(s.value)} /></Field>;
    case "select":
      return (
        <Field label={s.def.label} htmlFor={id} hint={hint}>
          <Select name={name} defaultValue={s.value === null ? "" : String(s.value)} options={[{ value: "", label: "Not set" }, ...(s.def.options ?? [])]} />
        </Field>
      );
    default:
      return <Field label={s.def.label} htmlFor={id} hint={hint}><Input name={name} defaultValue={s.value === null ? "" : String(s.value)} /></Field>;
  }
}

export default async function ModuleSettings({ params }: { params: Promise<{ ws: string; module: string }> }) {
  const { ws, module: moduleId } = await params;
  const actor = await requireActor(ws);
  const data = await admin.moduleSettings(actor, moduleId);
  if (!data) notFound();
  const editable = data.items.filter((s) => s.canEdit);
  const readOnly = data.items.filter((s) => !s.canEdit);
  return (
    <div className="max-w-3xl space-y-6">
      <PageHeader
        title={`${data.module.name} settings`}
        description={data.module.description}
        breadcrumbs={[{ label: "Apps", href: `/w/${ws}/settings/apps` }, { label: data.module.name }]}
      />
      {data.items.length === 0 ? (
        <EmptyState icon="sliders-horizontal" title="Nothing to set up" description={`${data.module.name} has no settings.`} />
      ) : editable.length === 0 ? (
        <EmptyState icon="lock" title="Only admins can change these settings" />
      ) : (
        <>
          <Card>
            <ActionForm action={saveModuleSettingsAction.bind(null, ws, data.module.id)} submitLabel="Save settings">
              {editable.map((s) => <Control key={s.def.key} s={s} />)}
            </ActionForm>
          </Card>
          {readOnly.length ? (
            <Card title="Managed by others" description="You can see these but not change them.">
              <dl className="space-y-3">
                {readOnly.map((s) => (
                  <div key={s.def.key} className="min-w-0">
                    <dt className="text-xs text-muted">{s.def.label}</dt>
                    <dd className="break-words">{display(s)}</dd>
                  </div>
                ))}
              </dl>
            </Card>
          ) : null}
        </>
      )}
    </div>
  );
}
