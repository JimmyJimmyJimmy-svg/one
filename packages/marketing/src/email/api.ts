/**
 * HTTP api for the email area (members + agents), all under /api/w/<ws>/marketing/email/...
 *   settings                         GET | PATCH {postalAddress}
 *   options                          GET  pickers (templates, segments, campaigns, forms)
 *   templates                        GET | POST
 *   templates/preview                POST {subject, preheader, blocks} -> {html, addressMissing, errors}
 *   templates/draft                  POST {brief} (AI feature; closed without AI)
 *   templates/<id>                   GET | PATCH | DELETE ; /duplicate POST ; /test POST {subject?}
 *   broadcasts                       GET | POST
 *   broadcasts/<id>                  GET | PATCH | DELETE ; /send POST {at?} ; /cancel POST ; /test POST ; /estimate GET
 *   sequences                        GET | POST
 *   sequences/<id>                   GET | PATCH | DELETE ; /activate POST ; /pause POST ; /enroll POST {contactIds?, emails?}
 *   sequences/<id>/agent             PUT {agentId, message} | {action: null}  ("Message an agent" when someone starts)
 *   contacts                         GET ?q= | POST ; contacts/import POST {csv, consent, tags}
 *   contacts/<id>                    GET | PATCH | DELETE ; /unsubscribe POST
 *   segments                         GET | POST ; segments/preview POST {rule}
 *   segments/<id>                    GET | PATCH | DELETE ; /members POST ; /members/<contactId> DELETE
 *   offline                          GET ?all=1 items that arrived while the app was off ; offline/review POST ; offline/<id>/start POST
 * Thin mapping onto ./server/*: the UI and agent tools call the same functions.
 */
import type { ModuleContext } from "@one/contract";
import { body, json, method, notFound, uuidParam } from "../shared/http.ts";
import * as audience from "./server/audience.ts";
import * as content from "./server/content.ts";
import { setAgentAction } from "./server/agent.ts";
import * as offline from "./server/offline.ts";
import { draftEmail } from "./server/ai.ts";

/** JSON body that may be empty (action endpoints). */
async function optBody(req: Request): Promise<Record<string, unknown>> {
  const text = await req.text();
  if (!text.trim()) return {};
  try {
    const v = JSON.parse(text);
    return v && typeof v === "object" && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

export async function emailApi(req: Request, ctx: ModuleContext, params: string[]): Promise<Response> {
  const [area, ...rest] = params;
  switch (area) {
    case "settings":
      if (rest.length) throw notFound();
      method(req, ["GET", "PATCH"]);
      if (req.method === "GET") return json(await content.getEmailSettings(ctx));
      return json(await content.updateEmailSettings(ctx, await body(req)));
    case "options":
      if (rest.length) throw notFound();
      method(req, ["GET"]);
      return json(await content.emailOptions(ctx));
    case "templates": return templates(req, ctx, rest);
    case "broadcasts": return broadcasts(req, ctx, rest);
    case "sequences": return sequences(req, ctx, rest);
    case "contacts": return contacts(req, ctx, rest);
    case "segments": return segments(req, ctx, rest);
    case "offline": return offlineItems(req, ctx, rest);
    default: throw notFound();
  }
}

async function offlineItems(req: Request, ctx: ModuleContext, [id, sub, ...rest]: string[]): Promise<Response> {
  if (rest.length) throw notFound();
  if (!id) {
    method(req, ["GET"]);
    return json(await offline.listOffline(ctx, { all: new URL(req.url).searchParams.get("all") === "1" }));
  }
  if (id === "review" && !sub) {
    method(req, ["POST"]);
    return json(await offline.reviewOffline(ctx));
  }
  if (sub === "start") {
    method(req, ["POST"]);
    return json(await offline.startOfflineItem(ctx, uuidParam(id)));
  }
  throw notFound();
}

async function templates(req: Request, ctx: ModuleContext, [id, sub, ...rest]: string[]): Promise<Response> {
  if (!id) {
    method(req, ["GET", "POST"]);
    if (req.method === "GET") return json({ templates: await content.listTemplates(ctx) });
    return json(await content.createTemplate(ctx, await optBody(req)), 201);
  }
  if (id === "preview" && !sub) {
    method(req, ["POST"]);
    return json(await content.previewTemplate(ctx, await body(req)));
  }
  if (id === "draft" && !sub) {
    method(req, ["POST"]);
    return json(await draftEmail(ctx, await body(req)));
  }
  const tid = uuidParam(id);
  if (rest.length) throw notFound();
  switch (sub) {
    case undefined:
      method(req, ["GET", "PATCH", "DELETE"]);
      if (req.method === "GET") return json(await content.getTemplate(ctx, tid));
      if (req.method === "PATCH") return json(await content.updateTemplate(ctx, tid, await body(req)));
      return json(await content.deleteTemplate(ctx, tid));
    case "duplicate":
      method(req, ["POST"]);
      return json(await content.duplicateTemplate(ctx, tid), 201);
    case "test":
      method(req, ["POST"]);
      return json(await content.testTemplate(ctx, tid, await optBody(req)));
    default:
      throw notFound();
  }
}

async function broadcasts(req: Request, ctx: ModuleContext, [id, sub, ...rest]: string[]): Promise<Response> {
  if (!id) {
    method(req, ["GET", "POST"]);
    if (req.method === "GET") return json({ broadcasts: await content.listBroadcasts(ctx) });
    return json(await content.createBroadcast(ctx, await body(req)), 201);
  }
  const bid = uuidParam(id);
  if (rest.length) throw notFound();
  switch (sub) {
    case undefined:
      method(req, ["GET", "PATCH", "DELETE"]);
      if (req.method === "GET") return json(await content.getBroadcast(ctx, bid));
      if (req.method === "PATCH") return json(await content.updateBroadcast(ctx, bid, await body(req)));
      return json(await content.deleteBroadcast(ctx, bid));
    case "send":
      method(req, ["POST"]);
      return json(await content.startBroadcast(ctx, bid, await optBody(req)));
    case "estimate":
      method(req, ["GET"]);
      return json(await content.freshEstimate(ctx, bid));
    case "cancel":
      method(req, ["POST"]);
      return json(await content.cancelBroadcast(ctx, bid));
    case "test":
      method(req, ["POST"]);
      return json(await content.testBroadcast(ctx, bid));
    default:
      throw notFound();
  }
}

async function sequences(req: Request, ctx: ModuleContext, [id, sub, ...rest]: string[]): Promise<Response> {
  if (!id) {
    method(req, ["GET", "POST"]);
    if (req.method === "GET") return json({ sequences: await content.listSequences(ctx) });
    return json(await content.createSequence(ctx, await body(req)), 201);
  }
  const sid = uuidParam(id);
  if (rest.length) throw notFound();
  switch (sub) {
    case undefined:
      method(req, ["GET", "PATCH", "DELETE"]);
      if (req.method === "GET") return json(await content.getSequence(ctx, sid));
      if (req.method === "PATCH") return json(await content.updateSequence(ctx, sid, await body(req)));
      return json(await content.deleteSequence(ctx, sid));
    case "activate":
      method(req, ["POST"]);
      return json(await content.setSequenceStatus(ctx, sid, "active"));
    case "pause":
      method(req, ["POST"]);
      return json(await content.setSequenceStatus(ctx, sid, "paused"));
    case "enroll":
      method(req, ["POST"]);
      return json(await content.enrollPeople(ctx, sid, await body(req)));
    case "agent":
      method(req, ["PUT"]);
      return json(await setAgentAction(ctx, sid, await body(req)));
    default:
      throw notFound();
  }
}

async function contacts(req: Request, ctx: ModuleContext, [id, sub, ...rest]: string[]): Promise<Response> {
  if (!id) {
    method(req, ["GET", "POST"]);
    if (req.method === "GET") {
      const sp = new URL(req.url).searchParams;
      return json(await audience.listContacts(ctx, { q: sp.get("q"), limit: Number(sp.get("limit")) || undefined }));
    }
    return json(await audience.addContact(ctx, await body(req)), 201);
  }
  if (id === "import" && !sub) {
    method(req, ["POST"]);
    return json(await audience.importContacts(ctx, await body(req)));
  }
  const cid = uuidParam(id);
  if (rest.length) throw notFound();
  switch (sub) {
    case undefined:
      method(req, ["GET", "PATCH", "DELETE"]);
      if (req.method === "GET") return json(await audience.getContact(ctx, cid));
      if (req.method === "PATCH") return json(await audience.updateContact(ctx, cid, await body(req)));
      return json(await audience.deleteContact(ctx, cid));
    case "unsubscribe":
      method(req, ["POST"]);
      return json(await audience.unsubscribeContact(ctx, cid));
    default:
      throw notFound();
  }
}

async function segments(req: Request, ctx: ModuleContext, [id, sub, extra, ...rest]: string[]): Promise<Response> {
  if (!id) {
    method(req, ["GET", "POST"]);
    if (req.method === "GET") return json(await audience.listSegments(ctx));
    return json(await audience.createSegment(ctx, await body(req)), 201);
  }
  if (id === "preview" && !sub) {
    method(req, ["POST"]);
    return json(await audience.previewRule(ctx, (await body(req)).rule));
  }
  const sid = uuidParam(id);
  if (rest.length) throw notFound();
  if (!sub) {
    method(req, ["GET", "PATCH", "DELETE"]);
    if (req.method === "GET") return json(await audience.getSegment(ctx, sid));
    if (req.method === "PATCH") return json(await audience.updateSegment(ctx, sid, await body(req)));
    return json(await audience.deleteSegment(ctx, sid));
  }
  if (sub !== "members") throw notFound();
  if (!extra) {
    method(req, ["POST"]);
    return json(await audience.addSegmentMembers(ctx, sid, await body(req)));
  }
  method(req, ["DELETE"]);
  return json(await audience.removeSegmentMember(ctx, sid, uuidParam(extra)));
}
