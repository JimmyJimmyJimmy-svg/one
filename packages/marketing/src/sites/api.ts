/** HTTP api for the website area (members + agents). Thin mapping onto ./service.ts; see the route list in index.tsx. */
import type { ModuleContext } from "@one/contract";
import { badRequest, body, json, method, notFound } from "../shared/http.ts";
import * as svc from "./service.ts";

export async function sitesApi(req: Request, ctx: ModuleContext, params: string[]): Promise<Response> {
  const [id, sub, ...rest] = params;
  if (!id) {
    method(req, ["GET", "POST"]);
    if (req.method === "GET") return json({ sites: await svc.listSites(ctx) });
    return json(await svc.createSite(ctx, await body(req)), 201);
  }
  if (id === "options") {
    method(req, ["GET"]);
    return json(await svc.pickerOptions(ctx));
  }
  if (id === "upload") {
    method(req, ["POST"]);
    let file: File | null = null;
    try {
      const fd = await req.formData();
      const f = fd.get("file");
      file = f instanceof File ? f : null;
    } catch {
      file = null;
    }
    if (!file) throw badRequest("Send the image as multipart form data in a field named file.");
    return json(await svc.uploadImage(ctx, { name: file.name, type: file.type, data: new Uint8Array(await file.arrayBuffer()) }), 201);
  }
  if (rest.length) throw notFound();
  switch (sub) {
    case undefined:
      method(req, ["GET", "PATCH", "DELETE"]);
      if (req.method === "GET") return json(await svc.getSite(ctx, id));
      if (req.method === "PATCH") return json({ site: await svc.updateSite(ctx, id, await body(req)) });
      await svc.deleteSite(ctx, id);
      return json({ ok: true });
    case "publish":
      method(req, ["POST"]);
      return json({ site: await svc.setSitePublished(ctx, id, true) });
    case "unpublish":
      method(req, ["POST"]);
      return json({ site: await svc.setSitePublished(ctx, id, false) });
    default:
      throw notFound();
  }
}

export async function pagesApi(req: Request, ctx: ModuleContext, params: string[]): Promise<Response> {
  const [id, sub, ...rest] = params;
  if (!id) {
    method(req, ["GET", "POST"]);
    if (req.method === "GET") return json({ pages: await svc.listPages(ctx, new URL(req.url).searchParams.get("siteId") ?? undefined) });
    return json({ page: await svc.createPage(ctx, await body(req)) }, 201);
  }
  if (id === "draft") {
    method(req, ["POST"]);
    if (sub) throw notFound();
    return json(await svc.draftPage(ctx, await body(req)));
  }
  if (rest.length) throw notFound();
  switch (sub) {
    case undefined:
      method(req, ["GET", "PATCH", "DELETE"]);
      if (req.method === "GET") return json(await svc.getPage(ctx, id));
      if (req.method === "PATCH") return json({ page: await svc.updatePage(ctx, id, await body(req)) });
      await svc.deletePage(ctx, id);
      return json({ ok: true });
    case "publish":
      method(req, ["POST"]);
      return json(await svc.publishPage(ctx, id));
    case "unpublish":
      method(req, ["POST"]);
      return json({ page: await svc.unpublishPage(ctx, id) });
    default:
      throw notFound();
  }
}

export async function formsApi(req: Request, ctx: ModuleContext, params: string[]): Promise<Response> {
  const [id, sub, ...rest] = params;
  if (!id) {
    method(req, ["GET", "POST"]);
    if (req.method === "GET") return json({ forms: await svc.listForms(ctx) });
    return json({ form: await svc.createForm(ctx, await body(req)) }, 201);
  }
  if (rest.length) throw notFound();
  switch (sub) {
    case undefined:
      method(req, ["GET", "PATCH", "DELETE"]);
      if (req.method === "GET") return json(await svc.getForm(ctx, id));
      if (req.method === "PATCH") return json({ form: await svc.updateForm(ctx, id, await body(req)) });
      await svc.deleteForm(ctx, id);
      return json({ ok: true });
    case "submissions": {
      method(req, ["GET"]);
      const limit = Number(new URL(req.url).searchParams.get("limit") ?? 200);
      return json({ submissions: await svc.listSubmissions(ctx, id, Number.isFinite(limit) ? limit : 200) });
    }
    default:
      throw notFound();
  }
}

export async function submissionsApi(req: Request, ctx: ModuleContext, params: string[]): Promise<Response> {
  method(req, ["GET"]);
  const [id, ...rest] = params;
  if (!id || rest.length) throw notFound();
  return json({ submission: await svc.getSubmission(ctx, id) });
}
