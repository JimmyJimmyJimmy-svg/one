import { EmptyState, PageHeader } from "@one/ui";
import { importableTypes, listEndpoints, listInboundHooks, P } from "../../server/service.ts";
import { typeName } from "../../names.ts";
import { RETRY_AFTER, DISABLE_AFTER_FAILING_DAYS, TOLERANCE_SECONDS } from "../../webhooks/outbound.ts";
import type { IntPageProps } from "../props.ts";
import { AddEndpointButton, CodeBlock, EndpointCard, InboundForm, InboundList } from "./DevelopersClient.tsx";

const VERIFY_EXAMPLE = `import crypto from "node:crypto";

// rawBody: the request body exactly as received (a string, before JSON.parse)
export function isFromOne(rawBody, header, secret) {
  const parts = Object.fromEntries(
    header.split(",").map((p) => p.trim().split("=")),
  );
  const t = Number(parts.t);
  // Refuse old messages (more than 5 minutes) so they cannot be replayed
  if (!t || Math.abs(Date.now() / 1000 - t) > ${TOLERANCE_SECONDS}) return false;
  const expected = crypto
    .createHmac("sha256", secret)
    .update(\`\${t}.\${rawBody}\`)
    .digest("hex");
  const given = header.split(",").map((p) => p.trim())
    .filter((p) => p.startsWith("v1=")).map((p) => p.slice(3));
  return given.some((v) => v.length === expected.length &&
    crypto.timingSafeEqual(Buffer.from(v), Buffer.from(expected)));
}

// Express example:
// app.post("/one-events", express.text({ type: "*/*" }), (req, res) => {
//   if (!isFromOne(req.body, req.get("One-Signature"), process.env.ONE_SECRET)) return res.sendStatus(401);
//   const event = JSON.parse(req.body);
//   res.sendStatus(200);
// });`;

/** Developers: webhooks out (with signature check), receiving addresses, Zapier and Make. */
export async function DevelopersPage({ ctx, base, ws }: IntPageProps) {
  const header = (
    <PageHeader title="Developers" description="Send events from One to your own tools, and receive data from them."
      breadcrumbs={[{ label: "Integrations", href: base }, { label: "Developers" }]} />
  );
  if (!ctx.can(P.manage)) {
    return (
      <div className="w-full">
        {header}
        <EmptyState icon="lock" title="Ask an admin" description="Only admins can set up webhooks and receiving addresses." />
      </div>
    );
  }
  const [endpoints, hooks, types] = await Promise.all([
    listEndpoints(ctx), listInboundHooks(ctx), ctx.can(P.import) ? importableTypes(ctx, "import") : Promise.resolve([]),
  ]);
  const hookTypes = types.map((t) => ({ ref: t.ref, label: typeName(t.ref, t.pluralLabel), app: t.app, fields: t.fields.filter((f) => !f.readOnly), importOptions: t.importOptions ?? [] }));
  const hours = Math.round(RETRY_AFTER.reduce((a, b) => a + b, 0) / 3600);

  return (
    <div className="flex w-full flex-col gap-3.5 @lg/main:gap-6">
      {header}

      <section aria-labelledby="dev-out" className="flex flex-col gap-3">
        <div className="flex flex-wrap items-end justify-between gap-3">
          <div className="min-w-0 flex-1 basis-64 px-1">
            <h2 id="dev-out" className="font-display text-xl font-medium text-fg">Send events to your tools</h2>
            <p className="mt-1 text-sm text-muted">
              When something happens in One, we send it to the web addresses (webhooks) you add here. If an address does not answer,
              we try again for about {hours} hours. An address that keeps failing for {DISABLE_AFTER_FAILING_DAYS} days is turned off.
            </p>
          </div>
          <div className="w-full [&>*]:w-full @sm/main:w-auto @sm/main:[&>*]:w-auto"><AddEndpointButton ws={ws} count={endpoints.length} /></div>
        </div>
        {endpoints.length === 0 ? (
          <div className="flex flex-col items-center gap-2.5 rounded-lg bg-subtle px-6 py-14 text-center">
            <p className="font-display text-[19px] font-medium leading-6 text-fg">No addresses yet</p>
            <p className="max-w-[380px] text-sm text-muted">Add the web address of a tool that should hear about new contacts, paid invoices and more.</p>
          </div>
        ) : (
          <ul className="flex flex-col gap-3">
            {endpoints.map((e) => <EndpointCard key={e.id} ws={ws} endpoint={e} />)}
          </ul>
        )}
      </section>

      <section aria-labelledby="dev-in" className="flex flex-col gap-3">
        <div className="px-1">
          <h2 id="dev-in" className="font-display text-xl font-medium text-fg">Receive data from your tools</h2>
          <p className="mt-1 text-sm text-muted">
            Create a private address for one kind of record, for example contacts. Your tool sends the details as JSON (one record, or a list of up to 200)
            and One adds or updates the records. Field names are matched the same way as spreadsheet columns. Requests that are not signed correctly are refused.
          </p>
        </div>
        {hooks.length > 0 ? <InboundList ws={ws} hooks={hooks} /> : (
          // W6 U14 I4: same empty-state look as "No addresses yet" above (same words, split into title + line).
          <div className="flex flex-col items-center gap-2.5 rounded-lg bg-subtle px-6 py-14 text-center">
            <p className="font-display text-[19px] font-medium leading-6 text-fg">No receiving addresses yet</p>
            <p className="max-w-[380px] text-sm text-muted">Create one below.</p>
          </div>
        )}
        <div className="rounded-lg bg-surface p-6 shadow-card max-lg:p-5">
          {hookTypes.length === 0 ? (
            <p className="text-sm text-muted">There is nothing that can be received yet. Turn on an app such as CRM, or check that you have access to import records.</p>
          ) : <InboundForm ws={ws} types={hookTypes} />}
        </div>
      </section>

      <section aria-labelledby="dev-zap" className="flex flex-col gap-3">
        <h2 id="dev-zap" className="px-1 font-display text-xl font-medium text-fg">Zapier and Make</h2>
        <div className="grid grid-cols-1 gap-3 @md/main:grid-cols-2 @lg/main:gap-4">
          <Steps title="Zapier" steps={[
            "To start a Zap from One: in Zapier, add the trigger \"Webhooks by Zapier\" and choose \"Catch Hook\".",
            "Copy the web address Zapier shows you.",
            "On this page, under Send events to your tools, choose \"Add an address\", paste it, and pick the events you want. Use \"Send test event\" so Zapier sees an example.",
            "To send from Zapier into One: create a receiving address above for the kind of record you want, for example contacts.",
            "In Zapier, add the action \"Webhooks by Zapier\" > \"POST\", paste the address, and choose JSON as the payload type.",
            "Add the fields to send, for example name and email. We match them to the contact fields, like spreadsheet columns.",
          ]} />
          <Steps title="Make" steps={[
            "To start a scenario from One: in Make, add the module \"Webhooks\" > \"Custom webhook\" and copy its address.",
            "On this page, under Send events to your tools, choose \"Add an address\", paste it, and pick the events you want. Use \"Send test event\" so Make learns the shape of the data.",
            "To send from Make into One: create a receiving address above for the kind of record you want.",
            "Add the \"HTTP\" > \"Make a request\" module: method POST, that address, body type JSON, with fields such as name and email. We match them to the record's fields.",
          ]} />
        </div>
      </section>
      <section aria-labelledby="dev-sig">
        <details className="group rounded-lg bg-surface shadow-card">
        <summary id="dev-sig" className="flex min-h-14 cursor-pointer list-none items-center justify-between gap-3 rounded-lg px-6 py-3 text-base font-semibold text-fg focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-accent max-lg:px-5">
          How to check that a request came from One
          <span aria-hidden className="text-[13px] font-semibold text-accent group-open:hidden">Show</span>
          <span aria-hidden className="hidden text-[13px] font-semibold text-accent group-open:inline">Hide</span>
        </summary>
        <div className="flex flex-col gap-3 border-t border-border px-6 pb-6 pt-4 text-sm text-fg max-lg:px-5 max-lg:pb-5">
          <p>Every request we send has a header that proves it came from One:</p>
          <code className="block overflow-x-auto whitespace-nowrap rounded-[12px] bg-subtle px-3.5 py-2.5 font-mono text-xs">One-Signature: t=1767225600,v1=5257a869e7...</code>
          <ul className="flex list-disc flex-col gap-1 pl-5 text-muted">
            <li><span className="font-mono text-xs text-fg">t</span> is the time we sent it, in seconds since 1970.</li>
            <li><span className="font-mono text-xs text-fg">v1</span> is an HMAC SHA-256 of the time, a dot, and the raw body (<span className="font-mono text-xs text-fg">{"<t>.<body>"}</span>), made with your signing secret, written in hex.</li>
            <li>Work out the same value on your side and compare. Refuse the request if they differ, or if <span className="font-mono text-xs text-fg">t</span> is more than 5 minutes old.</li>
            <li>A contact someone removed and then brought back is sent again as &quot;Contact added&quot;, with <span className="font-mono text-xs text-fg">&quot;restored&quot;: true</span> in its data. Skip it if your tool still has that person.</li>
            <li>Answer with any 2xx code to say you got it. Answer 410 to ask us to stop sending.</li>
          </ul>
          <CodeBlock label="Example in Node.js" code={VERIFY_EXAMPLE} />
        </div>
        </details>
      </section>
    </div>
  );
}

function Steps({ title, steps }: { title: string; steps: string[] }) {
  return (
    <div className="rounded-lg bg-surface p-6 shadow-card max-lg:p-5">
      <h3 className="text-base font-semibold text-fg">{title}</h3>
      <ol className="mt-2 flex list-decimal flex-col gap-1.5 pl-5 text-sm text-muted">
        {steps.map((s) => <li key={s}>{s}</li>)}
      </ol>
    </div>
  );
}
