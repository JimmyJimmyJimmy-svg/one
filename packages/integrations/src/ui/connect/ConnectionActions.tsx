"use client";
/** Header actions on a connection: sync now, pause / resume, reconnect, disconnect. Admins only (the page checks). */
import { Button, Checkbox, Modal, toast } from "@one/ui";
import { useRouter } from "next/navigation";
import { useState, useTransition } from "react";
import { catalogueEntry } from "../../catalogue.ts";
import { ActionButton, useIntApi } from "../kit.tsx";
import type { DisconnectResult } from "../../server/service.ts";
import { KeyForm } from "./KeyForm.tsx";
import { alsoCount, disconnectHeadline, mergeGroups, plural, usefulExamples } from "./wording.ts";

export interface ConnectionActionsProps {
  ws: string;
  base: string;
  id: string;
  provider: string;
  providerName: string;
  authKind: "oauth2" | "api_key" | "basic" | "other";
  paused: boolean;
  needsAttention: boolean;
  canReconnect: boolean;
}

export function ConnectionActions({ ws, base, id, provider, providerName, authKind, paused, needsAttention, canReconnect }: ConnectionActionsProps) {
  const call = useIntApi(ws);
  const router = useRouter();
  const [reOpen, setReOpen] = useState(false);
  const [reBusy, setReBusy] = useState(false);
  const [discOpen, setDiscOpen] = useState(false);

  async function reconnectOAuth() {
    setReBusy(true);
    try {
      const res = await call<{ url: string }>(`connect/${provider}/oauth`, "POST", { reconnectId: id });
      window.location.assign(res.url);
    } catch (err) {
      const msg = (err as Error).message || "Sign-in could not start. Try again.";
      setReBusy(false);
      // One's own app is not set up here: the connect page offers the business's own app details.
      if (/not set up/i.test(msg)) { router.push(`${base}/connect/${provider}?reconnect=${id}`); return; }
      toast(msg, { tone: "danger" });
    }
  }

  const reconnectBtn = canReconnect ? (
    <Button variant={needsAttention ? "primary" : "secondary"} icon="refresh-cw" loading={reBusy}
      onClick={() => (authKind === "oauth2" ? void reconnectOAuth() : setReOpen(true))}>
      Reconnect
    </Button>
  ) : null;

  // Design B m4: header buttons match Contacts and Invoices (36 px, 14 px text). m3: on phones they sit in an even
  // two-column grid, so Disconnect never wraps onto a lonely centred row.
  return (
    <>
      <div className="grid w-full grid-cols-2 gap-2 @sm/main:flex @sm/main:w-auto @sm/main:flex-wrap @sm/main:items-center [&>*:last-child:nth-child(odd)]:col-span-2">
        {needsAttention ? reconnectBtn : null}
        <ActionButton ws={ws} path={`connections/${id}/sync`} size="md" variant={needsAttention ? "secondary" : "primary"} icon="refresh-cw" disabled={paused}
          success="Syncing now. This page updates when it is done.">Sync now</ActionButton>
        {paused ? (
          <ActionButton ws={ws} path={`connections/${id}/resume`} size="md" icon="play" success="Resumed.">Resume</ActionButton>
        ) : (
          <ActionButton ws={ws} path={`connections/${id}/pause`} size="md" icon="pause" success="Paused. Nothing syncs until you resume.">Pause</ActionButton>
        )}
        {!needsAttention ? reconnectBtn : null}
        <Button variant="ghost" icon="trash-2" onClick={() => setDiscOpen(true)}>Disconnect</Button>
      </div>

      {authKind !== "oauth2" ? (
        <Modal open={reOpen} onClose={() => setReOpen(false)} title={`Reconnect ${providerName}`}>
          <p className="mb-4 text-sm text-muted">Paste new details. We check them with {providerName} before replacing the old ones, so a typo never breaks this connection.</p>
          <KeyForm ws={ws} provider={provider} providerName={providerName} base={base} reconnectId={id} onDone={() => setReOpen(false)} />
        </Modal>
      ) : null}

      <DisconnectDialog open={discOpen} onClose={() => setDiscOpen(false)} ws={ws} base={base} id={id} providerName={providerName}
        books={catalogueEntry(provider)?.apps.includes("Operations") ?? false} />
    </>
  );
}

function DisconnectDialog({ open, onClose, ws, base, id, providerName, books }: { open: boolean; onClose: () => void; ws: string; base: string; id: string; providerName: string; books: boolean }) {
  const call = useIntApi(ws);
  const router = useRouter();
  const [removeData, setRemoveData] = useState(false);
  const [busy, setBusy] = useState(false);
  const [leaving, startNav] = useTransition();
  const [result, setResult] = useState<DisconnectResult | null>(null);

  const goBack = () => startNav(() => router.push(base));
  async function run() {
    setBusy(true);
    try {
      const res = await call<DisconnectResult>(`connections/${id}/disconnect`, "POST", { deleteImported: removeData });
      if (removeData) setResult(res);
      else { toast(`${providerName} is disconnected.`, { tone: "success" }); goBack(); }
    } catch (err) {
      toast((err as Error).message || "Could not disconnect. Try again.", { tone: "danger" });
    } finally {
      setBusy(false);
    }
  }

  if (result) {
    return (
      // Check B4 n20: a short title (the shared dialog title is one line; long tool names were cut at 390 px).
      <Modal open={open} onClose={goBack} title="Disconnected"
        footer={<Button loading={leaving} onClick={goBack}>Done</Button>}>
        {/* Design B M7 / check A2 n8: one plain line first, then what happened to each group, as a report. */}
        <p className="text-base font-semibold text-fg">{disconnectHeadline(result)}</p>
        <p className="mt-1 text-sm text-muted">{providerName} is disconnected. Nothing in {providerName} was changed.</p>
        {result.kept.length > 0 || result.removed > 0 ? (
          <ul className="mt-4 flex flex-col gap-3 text-sm">
            {result.removed + alsoCount(result.alsoRemoved) > 0 ? (() => {
              // check B2 M7: the removed records get their own group, like the others; A4 n17b: what went with
              // removed people counts here too
              const total = result.removed + alsoCount(result.alsoRemoved);
              return (
                <li key="removed" className="rounded-[16px] bg-subtle px-4 py-3">
                  <p className="font-semibold text-fg">{plural(total, "record")} removed</p>
                  <p className="text-muted">Brought in by this connection and not used or changed in One since, so {total === 1 ? "it was" : "they were"} deleted.</p>
                  {/* Check B5 n25: the unnamed ones sit right under the count, so "N removed" and "Show all M" agree on sight. */}
                  {unnamedLine(result.removedUnnamed) ? <p className="mt-1 text-[13px] text-muted">{unnamedLine(result.removedUnnamed)}</p> : null}
                  {alsoLine(result.alsoRemoved) ? <p className="mt-1 text-[13px] text-muted">{alsoLine(result.alsoRemoved)}</p> : null}
                  <ExampleList examples={usefulExamples(result.removedExamples)} count={result.removed - unnamedCount(result.removedUnnamed)} />
                </li>
              );
            })() : null}
            {/* Check B4 n12: one card per outcome; several reasons for the same outcome are parts of that card. */}
            {(["voided", "archived", "kept"] as const).map((o) => {
              const groups = mergeGroups(result.kept.filter((k) => k.outcome === o));
              if (!groups.length) return null;
              const total = groups.reduce((a, g) => a + g.count, 0);
              return (
                <li key={o} className="rounded-[16px] bg-subtle px-4 py-3">
                  <p className="font-semibold text-fg">{plural(total, "record")} {o}</p>
                  {groups.map((k) => (
                    <div key={k.text} className={groups.length > 1 ? "mt-2" : undefined}>
                      <p className="text-muted">{groups.length > 1 ? `${plural(k.count, "record")}: ${k.text}` : k.text}</p>
                      <ExampleList examples={usefulExamples(k.examples)} count={k.count} />
                    </div>
                  ))}
                </li>
              );
            })}
          </ul>
        ) : null}
        {result.alreadyInOne?.count ? (
          // Check A5 n22: records One already had stay, with what this connection added to them (a note on a person).
          <div className="mt-3 rounded-[16px] bg-subtle px-4 py-3 text-sm">
            <p className="font-semibold text-fg">{plural(result.alreadyInOne.count, "record")} already in One stay{result.alreadyInOne.count === 1 ? "s" : ""}</p>
            <p className="text-muted">{result.alreadyInOne.count === 1 ? "It was" : "They were"} in One before you connected, so {result.alreadyInOne.count === 1 ? "it stays" : "they stay"}. What this connection filled in or added to {result.alreadyInOne.count === 1 ? "it" : "them"} (such as a note) stays too.</p>
            <ExampleList examples={usefulExamples(result.alreadyInOne.examples)} count={result.alreadyInOne.count} />
          </div>
        ) : null}
      </Modal>
    );
  }

  return (
    <Modal open={open} onClose={onClose} title={`Disconnect ${providerName}?`}
      footer={<>
        <Button variant="secondary" onClick={onClose} disabled={busy}>Cancel</Button>
        <Button variant="danger" loading={busy || leaving} onClick={() => void run()}>Disconnect</Button>
      </>}>
      <div className="flex flex-col gap-3">
        <p className="text-sm text-fg">One stops checking {providerName} for changes and deletes the saved access details. Nothing in {providerName} itself is changed.</p>
        <p className="text-sm text-muted">Records already brought in stay in One unless you choose to remove them below.</p>
        <Checkbox checked={removeData} onChange={(e) => setRemoveData(e.target.checked)}
          label="Also remove records this connection brought in (records changed in One since are kept)" />
        {removeData && books ? (
          // Posted documents are voided, not deleted; parties used only on them are archived.
          <p className="text-sm text-muted">Invoices, bills and payments already in your books are voided (reversed), not deleted, so your books keep the trail. Customers, suppliers and products used only on them are archived. Anything still in use, or changed in One since, is kept. You get a summary when it is done.</p>
        ) : null}
      </div>
    </Modal>
  );
}

/** Check A5 n20b: removed records named only by their list ("Also removed: 2 calendar meetings and 1 email."). */
const unnamedCount = (u: DisconnectResult["removedUnnamed"]) => (u ?? []).reduce((a, x) => a + x.count, 0);
function unnamedLine(u: DisconnectResult["removedUnnamed"]): string | null {
  const parts = (u ?? []).filter((x) => x.count > 0).map((x) => {
    const many = x.label.toLowerCase();
    return plural(x.count, many.endsWith("s") ? many.slice(0, -1) : many, many);
  });
  if (!parts.length) return null;
  return `Also removed: ${parts.length > 1 ? `${parts.slice(0, -1).join(", ")} and ${parts[parts.length - 1]}` : parts[0]}.`;
}

/** check A3 n17 / A4 n17b: what went with removed people ("Including 2 notes and 1 meeting or email ..."). */
function alsoLine(a: DisconnectResult["alsoRemoved"] | undefined): string | null {
  if (!a || (!a.notes && !a.meetingsAndEmails)) return null;
  const parts = [a.notes ? `${a.notes} note${a.notes === 1 ? "" : "s"}` : "", a.meetingsAndEmails ? `${a.meetingsAndEmails} meeting${a.meetingsAndEmails === 1 ? "" : "s"} or email${a.meetingsAndEmails === 1 ? "" : "s"}` : ""].filter(Boolean);
  return `Including ${parts.join(" and ")} brought in on the people removed.`;
}

/** Check A4 n20 / B3 n12: the named records as a list, 5 first, the rest behind "Show all". Past what the summary could
 * name (EXAMPLES_MAX) it says how many more there are. */
function ExampleList({ examples, count }: { examples: string[]; count: number }) {
  const [all, setAll] = useState(false);
  if (!examples.length) return null;
  const shown = all ? examples : examples.slice(0, 5);
  const unnamed = count - examples.length;
  return (
    <div className="mt-1 text-[13px] text-muted">
      <ul className="list-disc break-words pl-4">
        {shown.map((x, i) => <li key={`${i}:${x}`}>{x}</li>)}
      </ul>
      {examples.length > 5 ? (
        <button type="button" className="flex min-h-11 items-start pt-1 text-[13px] font-semibold text-accent underline-offset-2 hover:underline lg:min-h-0 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-accent" aria-expanded={all} onClick={() => setAll((v) => !v)}>
          {all ? "Show fewer" : `Show all ${examples.length}`}
        </button>
      ) : null}
      {(all || examples.length <= 5) && unnamed > 0 ? <p className="mt-1">{plural(unnamed, "more record")} not named here.</p> : null}
    </div>
  );
}
