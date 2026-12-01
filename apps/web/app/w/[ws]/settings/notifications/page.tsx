import { requireActor, admin } from "@/lib/one";
import { Card, PageHeader, EmptyState } from "@one/ui";
import { NotificationPrefRow } from "../_components/NotificationPrefRow";

export const metadata = { title: "Notification settings" };

export default async function NotificationSettings({ params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  const actor = await requireActor(ws);
  const prefs = await admin.notificationPrefs(actor);
  return (
    <div className="max-w-3xl space-y-6">
      <PageHeader title="Notifications" description="Choose which alerts also reach you by email. Every alert always shows up in One." />
      {prefs.length === 0 ? <EmptyState icon="bell" title="Nothing to configure yet" description="Apps add their alert types here as they're set up." /> : (
        <Card>
          <ul className="divide-y divide-border" aria-label="Notification preferences">
            {prefs.map((p) => (
              <NotificationPrefRow key={`${p.kind}:${p.email}:${p.custom}`} slug={ws} kind={p.kind} label={p.label} app={p.app} email={p.email} custom={p.custom} />
            ))}
          </ul>
        </Card>
      )}
    </div>
  );
}
