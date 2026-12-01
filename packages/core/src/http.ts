import "server-only";
import { lookup as dnsLookup } from "node:dns";
import { isIP, type LookupFunction } from "node:net";
import { isBlockedAddress } from "./ipguard";
import http from "node:http";
import https from "node:https";
import type { SafeHttp } from "@one/contract";

/** DNS lookup used by the socket itself: the address we validate is the address we connect to (no rebinding). */
const guardedLookup: LookupFunction = (hostname, options, cb) => {
  dnsLookup(hostname, { ...options, all: true }, (err, addrs) => {
    if (err) return (cb as (e: Error | null, a: string, f: number) => void)(err, "", 0);
    const list = (Array.isArray(addrs) ? addrs : [{ address: addrs as unknown as string, family: 4 }]) as { address: string; family: number }[];
    const bad = list.find((a) => isBlockedAddress(a.address));
    if (!list.length || bad) return (cb as (e: Error | null, a: string, f: number) => void)(new Error("Destination is not a public address"), "", 0);
    if ((options as { all?: boolean }).all) return (cb as unknown as (e: null, a: typeof list) => void)(null, list);
    (cb as (e: null, a: string, f: number) => void)(null, list[0]!.address, list[0]!.family);
  });
};

/** Guarded request (public addresses only, checked at connect time). `body` optional (vault fetch, OAuth token calls). */
export function guardedRequest(url: URL, method: string, headers: Record<string, string>, maxBytes: number, signal: AbortSignal, body?: Uint8Array) {
  return new Promise<{ status: number; headers: Record<string, string>; body: Uint8Array }>((resolve, reject) => {
    const host = url.hostname.replace(/^\[|\]$/g, "");
    if (isIP(host) && isBlockedAddress(host)) return reject(new Error("Destination is not a public address"));
    const lib = url.protocol === "https:" ? https : http;
    const req = lib.request(url, { method, headers, lookup: guardedLookup, signal, agent: false }, (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on("data", (c: Buffer) => {
        size += c.length;
        if (size > maxBytes) { chunks.push(c.subarray(0, c.length - (size - maxBytes))); res.destroy(); return; }
        chunks.push(c);
      });
      const done = () => {
        const h: Record<string, string> = {};
        for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) h[k] = Array.isArray(v) ? v.join(", ") : v;
        resolve({ status: res.statusCode ?? 0, headers: h, body: new Uint8Array(Buffer.concat(chunks)) });
      };
      res.on("end", done);
      res.on("close", done);
      res.on("error", reject);
    });
    req.on("error", reject);
    req.end(body);
  });
}

/** SSRF-guarded fetch: http(s) only, public addresses only (checked at connect time), 3 redirects, size/time caps. */
export const safeHttp: SafeHttp = {
  async fetch(url, opts) {
    const maxBytes = Math.min(opts?.maxBytes ?? 2_000_000, 10_000_000);
    const signal = AbortSignal.timeout(Math.min(opts?.timeoutMs ?? 8000, 20000));
    let current = new URL(url);
    let headers: Record<string, string> = { ...(opts?.headers ?? {}) };
    for (let hop = 0; hop < 4; hop++) {
      if (current.protocol !== "http:" && current.protocol !== "https:") throw new Error("Only http(s) URLs are allowed");
      if (current.username || current.password) throw new Error("Credentials in URLs are not allowed");
      const res = await guardedRequest(current, opts?.method ?? "GET", { "user-agent": "OneBot/0.1 (+link preview)", ...headers }, maxBytes, signal);
      if (res.status >= 300 && res.status < 400 && res.headers.location) {
        const next = new URL(res.headers.location, current);
        // Never carry credentials to another host.
        if (next.host !== current.host) headers = Object.fromEntries(Object.entries(headers).filter(([k]) => !/^(authorization|cookie|proxy-authorization|x-api-key)$/i.test(k)));
        current = next;
        continue;
      }
      return { status: res.status, url: current.toString(), headers: res.headers, body: res.body };
    }
    throw new Error("Too many redirects");
  },
};
