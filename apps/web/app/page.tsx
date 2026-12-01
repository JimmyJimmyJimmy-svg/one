import { redirect } from "next/navigation";
import { currentUser, workspaces } from "@/lib/one";

export default async function Root() {
  const user = await currentUser();
  if (!user) redirect("/login");
  const list = await workspaces.workspacesFor(user.id);
  redirect(list[0] ? `/w/${list[0].slug}` : "/onboarding");
}
