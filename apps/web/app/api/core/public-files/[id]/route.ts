import { publicFile } from "@/lib/one";

/** Files stored with public: true (site and email images). No sign-in; long cache. */
export async function GET(_req: Request, { params }: { params: Promise<{ id: string }> }) {
  const { id } = await params;
  if (!/^[0-9a-f-]{36}$/.test(id)) return new Response("Not found", { status: 404 });
  const f = await publicFile(id);
  if (!f) return new Response("Not found", { status: 404 });
  const image = /^image\/(png|jpeg|gif|webp|avif)$/.test(f.content_type);
  return new Response(new Uint8Array(f.data), {
    headers: {
      "content-type": f.content_type,
      "content-length": String(f.size),
      "content-disposition": `${image ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(f.name)}`,
      "cache-control": "public, max-age=86400, immutable",
      "content-security-policy": "default-src 'none'; sandbox",
      "x-content-type-options": "nosniff",
      "access-control-allow-origin": "*",
    },
  });
}
