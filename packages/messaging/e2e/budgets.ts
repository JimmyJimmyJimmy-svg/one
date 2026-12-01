/** Speed budgets are asserted against https (staging) by default; ONE_PERF_BUDGETS=1/0 forces them on/off. */
export const budgetsOn = () => (process.env.ONE_PERF_BUDGETS ? process.env.ONE_PERF_BUDGETS === "1" : /^https:/.test(process.env.ONE_E2E_URL ?? ""));
export const median = (xs: number[]) => { const s = [...xs].sort((a, b) => a - b); return s[Math.floor(s.length / 2)]!; };
