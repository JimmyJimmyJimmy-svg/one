import "server-only";
/**
 * File bytes backend. Default "db" (bytea in one.files). ONE_FILE_STORAGE=supabase stores bytes in a PRIVATE
 * Supabase Storage bucket (ONE_STORAGE_BUCKET, default "one-files") via the service key; one.files keeps metadata
 * and storage_key. Access control stays in core's download routes; the bucket is never public.
 */
const base = () => (process.env.SUPABASE_URL || "").replace(/\/$/, "");
const key = () => process.env.SUPABASE_SERVICE_ROLE_KEY || "";
const bucket = () => process.env.ONE_STORAGE_BUCKET || "one-files";

export const objectStorageEnabled = () => process.env.ONE_FILE_STORAGE === "supabase" && !!base() && !!key();

const auth = () => ({ Authorization: `Bearer ${key()}`, apikey: key() });
const objectUrl = (k: string) => `${base()}/storage/v1/object/${bucket()}/${k.split("/").map(encodeURIComponent).join("/")}`;

let bucketReady: Promise<void> | null = null;
function ensureBucket(): Promise<void> {
  bucketReady ??= (async () => {
    const r = await fetch(`${base()}/storage/v1/bucket/${bucket()}`, { headers: auth() });
    if (r.ok) {
      const b = (await r.json()) as { public?: boolean };
      if (b.public) throw new Error(`Storage bucket ${bucket()} is public; refusing to use it`);
      return;
    }
    const c = await fetch(`${base()}/storage/v1/bucket`, {
      method: "POST", headers: { ...auth(), "Content-Type": "application/json" },
      body: JSON.stringify({ id: bucket(), name: bucket(), public: false, file_size_limit: 10 * 1024 * 1024 }),
    });
    if (!c.ok && c.status !== 409) throw new Error(`Could not create storage bucket (${c.status})`);
  })().catch((e) => { bucketReady = null; throw e; });
  return bucketReady;
}

export async function putObject(k: string, data: Uint8Array, contentType: string): Promise<void> {
  await ensureBucket();
  const r = await fetch(objectUrl(k), {
    method: "POST", headers: { ...auth(), "Content-Type": contentType || "application/octet-stream", "x-upsert": "true" },
    body: Buffer.from(data),
  });
  if (!r.ok) throw new Error(`File upload failed (${r.status})`);
}

export async function getObject(k: string): Promise<Uint8Array | null> {
  const r = await fetch(objectUrl(k), { headers: auth() });
  if (r.status === 404 || r.status === 400) return null;
  if (!r.ok) throw new Error(`File download failed (${r.status})`);
  return new Uint8Array(await r.arrayBuffer());
}

/** Delete an object. Throws on failure so callers can retry; deleted files must not linger in the bucket. */
export async function removeObject(k: string): Promise<void> {
  const r = await fetch(`${base()}/storage/v1/object/${bucket()}`, {
    method: "DELETE", headers: { ...auth(), "Content-Type": "application/json" }, body: JSON.stringify({ prefixes: [k] }),
  });
  if (!r.ok) throw new Error(`File delete failed in storage (${r.status})`);
}
