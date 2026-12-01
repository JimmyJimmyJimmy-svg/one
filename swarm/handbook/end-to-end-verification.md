# End-to-end verification of user-facing flows

A flow that a real person runs has layers: a form renders, captures its fields, posts them in some shape, the server
extracts them, the database stores them, a job sends an email, a connection redirects through a sign-in page and
exchanges a token. A test that enters at one layer skips the ones before it. So before any credential, link, form or
connection reaches a person (the maintainer acting as a user, a teammate, a customer), the flow is run **exactly as
that person will run it**, against the deployed build, with their kind of input [F-CT-12, F-CT-6].

The person must never be the first to test it.

## 1. Which changes need it

- A new or changed form and the endpoint that receives it.
- A new or changed email or notification and what triggers it.
- Sign-up, sign-in, invitation, password and session changes.
- A new or changed connection (OAuth app, API key form, webhook in or out) and the shared OAuth callback.
- Any change to environment variables that hold credentials for one of the above.
- A new approval or confirmation screen and its server handler.
- A cross-module flow (for example: a deal is won, a draft invoice appears in Operations, the owner is notified, the
  contact joins a marketing segment).

## 2. How

**Forms -> database -> email**

1. Send the request in the exact shape the browser sends: the same field names, nesting and encoding, taken from the
   form component (or captured from a real submission), not from the server's idea of the shape. A past failure: the
   form sent attribution fields at the top level while the server read them from a nested object; every attribution
   column was stored empty, and a server-side test that injected the nested shape passed.
2. Check the stored row column by column (the fields you sent, with the values you sent), not only the response.
3. Check delivery in the email provider's log or staging's email log (staging sends only to an allow-list), and that
   the body contains what it should. "The server logged a send" is not delivery.

**Connections and sign-in**

1. Walk every stage a real client walks, in order, each with its own expected result: discovery or metadata
   endpoints if the protocol uses them, the authorize page with the real credential, the redirect back with a code,
   the token exchange, the first real call with the token, refresh, and disconnect.
2. Use the credential the person will use, through the page they will use. A past failure: a direct call with a
   token worked, but the client's own sign-in path validated the token against a different store and showed
   "Invalid API key" to the person with the correct token.
3. A wrong credential produces a plain-language error that says what to do.
4. Use the provider's sandbox or test mode, or a faithful mock (`test-rules.md` T-19, T-20); say which.

**Cross-module flows**

1. Assert "not yet" before "now" on each step (`test-rules.md` T-5).
2. Read values, not just presence: amounts, dates, names, the link to the source record.
3. Check the switched-off case: with the receiving app off, the flow does what the product promises (for example,
   data is kept and shown as "arrived while this app was off", automatic actions are not replayed).

**Credentials in environment variables**

- After setting a variable on any host, read it back and compare its byte length (or a hash) with the source. Some
  hosting tools show a variable as present and encrypted even when its value is empty.
- Never print the value while doing this.

## 3. Evidence in the result handoff

```json
"e2e_evidence": {
  "surface": "form | email | sign_in | connection | cross_module | other",
  "build": "<snapshot id>",
  "stages": [
    {"stage": "submit in browser shape", "expected": "ok + record id", "actual": "ok + 7f3c...", "pass": true},
    {"stage": "row columns", "expected": "utm_source=search", "actual": "utm_source=search", "pass": true},
    {"stage": "email delivered", "expected": "delivery event", "actual": "delivered 10:14:03Z", "pass": true}
  ],
  "provider_evidence": "sandbox | test mode | mock | none (why)",
  "run_at": "2026-05-04T10:15:00Z",
  "evidence_paths": ["path/to/run_output.txt"]
}
```

A hand-over to a person without this object is incomplete, however small the change. If one stage is slow (cold
caches, slow security policies), make the stage faster to run; do not skip it. A stage that is routinely more than
five times slower than expected is filed as a surprise.
