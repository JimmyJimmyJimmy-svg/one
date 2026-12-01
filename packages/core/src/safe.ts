/** Only same-origin relative paths; rejects "//x", "/\\x", schemes and control chars. */
export function safeNext(n: string | null | undefined): string {
  if (!n || !/^\/(?![/\\])[^\s\\]*$/.test(n)) return "/";
  try {
    const u = new URL(n, "https://one.invalid");
    return u.origin === "https://one.invalid" ? u.pathname + u.search + u.hash : "/";
  } catch {
    return "/";
  }
}
