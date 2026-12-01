import { auth, config, workspaces, privilegedSql, installedModules, AuthError, channels } from "@/lib/one";

export const dynamic = "force-dynamic";

/**
 * Staging/test only (ONE_DEV_TOOLS=true + CRON_SECRET bearer). Idempotent demo workspace:
 * owner + member + AI agent, all apps on. Body: { password: string } for the demo accounts.
 */
export async function POST(req: Request) {
  if (!config.devTools()) return new Response("Not found", { status: 404 });
  const secret = config.cronSecret();
  if (!secret || !channels.safeEqual(req.headers.get("authorization") ?? "", `Bearer ${secret}`)) return new Response("Unauthorized", { status: 401 });
  const { password } = (await req.json().catch(() => ({}))) as { password?: string };
  if (!password || password.length < 12) return Response.json({ error: "password (>=12 chars) required" }, { status: 400 });

  const ensureUser = async (name: string, email: string) => {
    try { return await auth.signUp({ name, email, password }); }
    catch (e) {
      if (e instanceof AuthError && e.code === "EMAIL_TAKEN") return auth.signInWithPassword(email, password);
      throw e;
    }
  };
  const owner = await ensureUser("Dana Whitfield", "demo-owner@example.com");
  const member = await ensureUser("Sam Okafor", "demo-member@example.com");
  let ws = await workspaces.getWorkspaceBySlug("demo");
  if (!ws) ws = await workspaces.createWorkspace(owner, { name: "Northwind Studio", slug: "demo", modules: installedModules().map((m) => m.id) });
  await privilegedSql()`insert into one.memberships (workspace_id, principal_id, role_id) values (${ws.id}, ${member.id}, 'member') on conflict do nothing`;
  const actor = (await workspaces.actorFor("demo", owner.id))!;
  for (const m of installedModules()) if (!actor.workspace.activeModules.includes(m.id)) await workspaces.setModuleActive(actor, m.id, true);
  const agents = await workspaces.agentsOf(ws.id);
  if (!agents.some((a) => a.name === "Research Assistant"))
    await workspaces.createAgent(actor, { name: "Research Assistant", description: "Looks up companies and drafts follow-ups.", roleId: "member" });
  const [n] = await privilegedSql()<{ n: number }[]>`select count(*)::int n from one.notifications where workspace_id = ${ws.id} and recipient_id = ${owner.id}`;
  if (!n?.n) await privilegedSql()`insert into one.notifications (workspace_id, recipient_id, module_id, kind, title, body, link)
    values (${ws.id}, ${owner.id}, 'core', 'core.welcome', 'Welcome to Northwind Studio', 'This is a demo workspace with every app turned on.', ${"/w/demo"})`;
  const seeded = await workspaces.seedDemoModules(ws.id);
  return Response.json({ ok: seeded.every((s) => s.ok), workspace: "/w/demo", seeded, accounts: ["demo-owner@example.com", "demo-member@example.com"] });
}
