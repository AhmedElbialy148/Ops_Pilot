import "server-only";
import { createHmac } from "node:crypto";
import { isIP, isIPv4 } from "node:net";
import { env } from "@/server/db/env";

/**
 * The visitor's network address. This is the only place that decides which header to trust.
 * Vercel replaces `x-forwarded-for` with the real address, so a visitor cannot choose it. Behind a proxy
 * that appends instead, the last entry is the one that proxy saw. Any other host must set this header itself.
 */
export function clientAddress(headers: Headers): string | null {
  const last = headers.get("x-forwarded-for")?.split(",").at(-1)?.trim() ?? "";
  return isIP(last) ? last : null;
}

/**
 * The part of an address that identifies one visitor. An IPv6 connection usually owns a whole /64 network and can
 * change address within it at will, so the limit applies to the network.
 */
function visitorNetwork(address: string): string {
  if (isIPv4(address)) return address;
  // URL parsing gives every spelling of an IPv6 address the same compressed form.
  if (!URL.canParse(`http://[${address}]`)) return "unknown";
  const [start = "", end] = new URL(`http://[${address}]`).hostname.slice(1, -1).split("::");
  const before = start ? start.split(":") : [];
  const after = end ? end.split(":") : [];
  const groups = [...before, ...Array<string>(8 - before.length - after.length).fill("0"), ...after];
  // ::ffff:a.b.c.d is an IPv4 visitor.
  if (groups.slice(0, 6).join(":") === "0:0:0:0:0:ffff") {
    return groups.slice(6).flatMap((group) => [parseInt(group, 16) >> 8, parseInt(group, 16) & 255]).join(".");
  }
  return `${groups.slice(0, 4).join(":")}::/64`;
}

/** Keyed, because plain hashes of network addresses can be reversed by trying them all. */
export function hashAddress(address: string | null): string {
  // Visitors without a usable address share one limit.
  return createHmac("sha256", env.addressHashSecret()).update(address ? visitorNetwork(address) : "unknown").digest("hex");
}
