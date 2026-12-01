/**
 * Area "plan" of @one/marketing: Overview (module home), goals + tests, campaigns + creative, content calendar,
 * and the hourly stats rollup. Owned by the plan build unit; see shared/types.ts Part.
 *
 * Pages:  ""            Overview
 *         plan[/<goal>] goals list / goal with its tests
 *         campaigns[/<id>[/creative|emails|pages]]
 *         calendar?view=month|week&d=YYYY-MM-DD
 * API:    plan[/goals[/<id>] | /hypotheses[/<id>[/start|pause|decide]] | /options]
 *         campaigns[/<id>[/assets[/<assetId>|/upload|/generate] | /emails | /pages]]
 *         calendar[/<id>[/move]]   stats[?scopeType=&scopeIds=&from=&to=] | stats/rollup (POST)
 */
import { job } from "@one/contract";
import type { Part } from "../shared/types.ts";
import { planApi } from "./api.ts";
import { planPages } from "./pages.tsx";
import { runStatsRollup } from "./rollup.ts";
import { planEntities, planTools } from "./tools.ts";

export const plan: Part = {
  pages: planPages,
  api: planApi,
  jobs: [
    // Hourly at :07 (off the top of the hour); also enqueued with key "soon" when a test starts.
    job("marketing.stats.rollup", async (_payload, ctx) => {
      await runStatsRollup(ctx);
    }, "7 * * * *"),
  ],
  tools: planTools,
  entities: planEntities,
};
