import { test } from "node:test";
import assert from "node:assert/strict";
import { pickable } from "../access.ts";
import { oneToOneEmailWarning } from "../consent.ts";

test("m5: owner pickers drop the system agent and mark guests view-only, listed last", () => {
  const out = pickable([
    { value: "g", label: "Gail", guest: true },
    { value: "s", label: "Automations", system: true },
    { value: "m", label: "Mo" },
    { value: "a", label: "Ana" },
  ]);
  assert.deepEqual(out, [
    { value: "m", label: "Mo" },
    { value: "a", label: "Ana" },
    { value: "g", label: "Gail (guest, view only)" },
  ]);
});

test("m3: one-to-one email warns only for 'No permission'; opt-out is refused elsewhere, others pass", () => {
  const w = (consentBasis: string | null, emailOptedOut = false) => oneToOneEmailWarning({ consentBasis, emailOptedOut, name: "Lena" });
  assert.ok(w("none")?.ask.includes("Lena"));
  assert.equal(w("none", true), null);
  for (const b of ["express", "implied", null]) assert.equal(w(b), null);
});
