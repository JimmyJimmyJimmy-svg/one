import { BlockList, isIP } from "node:net";

/** Non-public ranges (RFC 6890 and friends). IPv4-mapped and NAT64 IPv6 are blocked wholesale. */
const blocked = new BlockList();
for (const [net, bits] of [
  ["0.0.0.0", 8], ["10.0.0.0", 8], ["100.64.0.0", 10], ["127.0.0.0", 8], ["169.254.0.0", 16], ["172.16.0.0", 12],
  ["192.0.0.0", 24], ["192.0.2.0", 24], ["192.88.99.0", 24], ["192.168.0.0", 16], ["198.18.0.0", 15],
  ["198.51.100.0", 24], ["203.0.113.0", 24], ["224.0.0.0", 4], ["240.0.0.0", 4],
] as const) blocked.addSubnet(net, bits, "ipv4");
for (const [net, bits] of [
  ["::", 128], ["::1", 128], ["64:ff9b::", 96], ["64:ff9b:1::", 48], ["100::", 64], ["2001::", 23],
  ["2001:db8::", 32], ["2002::", 16], ["fc00::", 7], ["fe80::", 10], ["fec0::", 10], ["ff00::", 8],
] as const) blocked.addSubnet(net, bits, "ipv6");

// Kept separate: BlockList maps IPv4 lookups onto ::ffff:0:0/96, so this rule may only be applied to IPv6 input.
const mapped = new BlockList();
mapped.addSubnet("::ffff:0:0", 96, "ipv6");
mapped.addSubnet("::", 96, "ipv6"); // deprecated IPv4-compatible
mapped.addSubnet("::ffff:0:0:0", 96, "ipv6"); // IPv4-translated

export function isBlockedAddress(ip: string): boolean {
  const fam = isIP(ip);
  if (!fam) return true;
  if (fam === 6 && mapped.check(ip, "ipv6")) return true; // IPv4-mapped IPv6 literals: never needed, often a bypass
  return blocked.check(ip, fam === 4 ? "ipv4" : "ipv6");
}

