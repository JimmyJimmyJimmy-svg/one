/** Area "sites" of @one/marketing. Owned by the sites build unit; see shared/types.ts Part. */
import type { Part } from "../shared/types.ts";
import { formsApi, pagesApi, sitesApi, submissionsApi } from "./api.ts";
import { hostedPage, hostedPageMetadata, pageviewPixel, siteFiles, submitForm } from "./public.tsx";
import { sitesPage } from "./pages.tsx";
import { siteEntities, siteTools } from "./tools.ts";

export const sites: Part = {
  pages: { sites: sitesPage },
  api: { sites: sitesApi, pages: pagesApi, forms: formsApi, submissions: submissionsApi },
  publicApi: { v: pageviewPixel, f: (req, ctx) => submitForm(req, ctx), s: siteFiles },
  publicPage: { s: hostedPage },
  publicPageMetadata: { s: hostedPageMetadata },
  tools: siteTools,
  entities: siteEntities,
};
