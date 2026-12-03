import type { IncomingMessage } from "node:http";
import { BlockList, isIP } from "node:net";

// The address a per-client limit keys on, from Fly's proxy header only when Fly's
// proxy sent it. test/flyClientIp.test.ts holds it to the vectors in
// test/fixtures/flyClientIp.vectors.json.

const flyProxyPeers = new BlockList();
flyProxyPeers.addSubnet("172.16.0.0", 12, "ipv4");
// All of loopback's /8: BlockList masks the address to the prefix.
flyProxyPeers.addSubnet("127.0.0.1", 8, "ipv4");
flyProxyPeers.addAddress("::1", "ipv6");

const sixPn = new BlockList();
sixPn.addSubnet("fdaa::", 16, "ipv6");

function sixPnMachine(address: string): string {
  if (address.includes(".") || address.includes("%")) return address;
  const [head = "", tail, extra] = address.split("::");
  if (extra !== undefined) return address;
  const parse = (part: string) => (part ? part.split(":").map((group) => Number.parseInt(group, 16)) : []);
  const left = parse(head);
  const right = tail === undefined ? [] : parse(tail);
  const groups = [...left, ...Array<number>(tail === undefined ? 0 : 8 - left.length - right.length).fill(0), ...right];
  if (groups.length !== 8 || groups.some((group) => !(group >= 0 && group <= 0xffff))) return address;
  return [...groups.slice(0, 7), 0].map((group) => group.toString(16)).join(":");
}

/**
 * The address a per-client limit keys on. `fly-client-ip` is honoured only
 * from Fly's proxy (172.16.0.0/12) or loopback, and only when it parses as an
 * address; a direct 6PN caller (fdaa::/16) is keyed on its Machine's /112,
 * anyone else on the socket's peer. No `x-forwarded-for` fallback. Empty when
 * the socket has no peer address.
 */
export function flyClientIp(req: IncomingMessage): string {
  const raw = req.socket?.remoteAddress ?? "";
  const mapped = raw.toLowerCase().startsWith("::ffff:") ? raw.slice(7) : "";
  const peer = isIP(mapped) === 4 ? mapped : raw;
  const family = isIP(peer);
  if (family === 6 && sixPn.check(peer, "ipv6")) return sixPnMachine(peer);
  if (family === 0 || !flyProxyPeers.check(peer, family === 4 ? "ipv4" : "ipv6")) return peer;
  const header = req.headers["fly-client-ip"];
  const value = (Array.isArray(header) ? header[0] : header)?.trim();
  return value && isIP(value) !== 0 ? value : peer;
}
