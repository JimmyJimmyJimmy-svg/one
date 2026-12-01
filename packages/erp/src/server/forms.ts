/** FormData -> op Input. Repeated names become arrays; internal fields (__*, $ACTION_*) are dropped. Shared by every area. */
import type { Input } from "./util.ts";

export function formToInput(fd: FormData): Input {
  const out: Input = {};
  for (const [k, v] of fd.entries()) {
    if (k.startsWith("__") || k.startsWith("$ACTION")) continue;
    if (k in out) {
      const cur = out[k];
      out[k] = Array.isArray(cur) ? [...cur, v] : [cur, v];
    } else out[k] = v;
  }
  return out;
}
