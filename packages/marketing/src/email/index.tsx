/** Area "email" of @one/marketing: audience, templates, broadcasts, sequences, tracking. See shared/types.ts Part. */
import type { Part } from "../shared/types.ts";
import { emailApi } from "./api.ts";
import { consumes, jobs, onActivate, onDeactivate } from "./handlers.ts";
import { emailPage } from "./pages.tsx";
import { clickRedirect, openPixel, unsubscribeApi, unsubscribePage } from "./public.tsx";
import { emailEntities, emailTools } from "./tools.ts";

export const email: Part = {
  pages: { email: emailPage },
  api: { email: emailApi },
  publicApi: { u: unsubscribeApi, o: openPixel, c: clickRedirect, "s/-/c": clickRedirect },
  publicPage: { u: unsubscribePage },
  consumes,
  jobs,
  tools: emailTools,
  entities: emailEntities,
  onActivate,
  onDeactivate,
};
