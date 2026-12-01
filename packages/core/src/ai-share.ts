/** Pure AI allowance math (no DB), shared by the gate and its tests. */
/** Tokens one ordinary AI call needs (prompt + reply); below this the day's allowance counts as used up. */
export const AI_MIN_CALL_TOKENS = 2000;
/** Tests' share of the daily allowance: ONE_AI_TEST_TOKEN_SHARE, else half. */
export function aiTestShare(dailyCap: number, env: string | undefined = process.env.ONE_AI_TEST_TOKEN_SHARE): number {
  const n = Number(env ?? "");
  return Number.isFinite(n) && n > 0 ? Math.min(Math.floor(n), dailyCap) : Math.floor(dailyCap / 2);
}
/** Tokens a test-run call may still use: within both the day's allowance and the tests' share; 0 once less than one call is left. */
export function aiTestLeft(dailyCap: number, usedToday: number, share: number, testUsed: number): number {
  const left = Math.min(dailyCap - usedToday, share - testUsed);
  return left <= Math.min(AI_MIN_CALL_TOKENS, Math.floor(share / 10)) ? 0 : left;
}
