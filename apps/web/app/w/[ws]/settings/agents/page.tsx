import { redirect } from "next/navigation";

/** Agents moved to the top-level AI team page. Old links land there. */
export default async function Agents({ params }: { params: Promise<{ ws: string }> }) {
  const { ws } = await params;
  redirect(`/w/${ws}/agents`);
}
