"use client";

/** Last-resort boundary (root layout failed): plain markup, no shared components. Daylight card look via inline CSS. */
const css = `
.ge{--bg:#E9ECEF;--surface:#FFFFFF;--subtle:#F2F4F6;--fg:#14171A;--muted:#4B535C;--faint:#5B636D;--ink:#14171A;--ink-fg:#FFFFFF;--accent:#0A6B63;--shadow:0 1px 2px rgb(20 23 26 / .05),0 8px 24px -12px rgb(20 23 26 / .12)}
@media (prefers-color-scheme: dark){.ge{--bg:#101214;--surface:#1A1D21;--subtle:#22262B;--fg:#ECEEF0;--muted:#AEB5BD;--faint:#929AA4;--ink:#ECEEF0;--ink-fg:#101214;--accent:#5ED3C4;--shadow:0 0 0 1px rgb(44 49 55)}}
.ge{margin:0;min-height:100dvh;background:var(--bg);color:var(--fg);font-family:Figtree,ui-sans-serif,system-ui,sans-serif;-webkit-font-smoothing:antialiased;display:flex;align-items:flex-start;justify-content:center;padding:96px 16px;box-sizing:border-box}
.ge-card{width:100%;max-width:608px;box-sizing:border-box;background:var(--surface);border-radius:20px;box-shadow:var(--shadow);padding:72px 24px;display:flex;flex-direction:column;align-items:center;text-align:center;gap:12px}
.ge-icon{width:64px;height:64px;border-radius:50%;background:var(--subtle);color:var(--muted);display:grid;place-items:center}
.ge h1{margin:0;font-family:'Bricolage Grotesque',Figtree,ui-sans-serif,sans-serif;font-weight:500;font-size:26px;line-height:31px;letter-spacing:-0.025em}
.ge p{margin:0;font-size:15px;line-height:23px;color:var(--muted)}
.ge .ge-ref{font-size:13px;line-height:18px;color:var(--faint);margin-top:8px}
.ge button{margin-top:8px;height:44px;padding:0 18px;border-radius:999px;border:1px solid transparent;background:var(--ink);color:var(--ink-fg);font:inherit;font-size:14px;font-weight:600;cursor:pointer}
.ge button:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
`;

export default function GlobalError({ error, reset }: { error: Error & { digest?: string }; reset: () => void }) {
  return (
    <html lang="en">
      <body className="ge">
        <style dangerouslySetInnerHTML={{ __html: css }} />
        <div className="ge-card">
          <span className="ge-icon" aria-hidden="true">
            <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.75" strokeLinecap="round" strokeLinejoin="round"><circle cx="12" cy="12" r="10" /><path d="M12 8v4M12 16h.01" /></svg>
          </span>
          <h1>Something went wrong</h1>
          <p>Try again, and if it keeps happening, reload the page.</p>
          <button onClick={() => reset()}>Try again</button>
          {error.digest ? <p className="ge-ref">Reference: {error.digest}</p> : null}
        </div>
      </body>
    </html>
  );
}
