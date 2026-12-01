import { privilegedSql } from "@/lib/one";
import { CONTRACT_VERSION } from "@one/contract";

export const dynamic = "force-dynamic";

export async function GET() {
  try {
    await privilegedSql()`select 1`;
    return Response.json({ ok: true, contract: CONTRACT_VERSION });
  } catch {
    return Response.json({ ok: false }, { status: 503 });
  }
}
