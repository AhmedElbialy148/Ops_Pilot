import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { clientAddress, hashAddress } from "@/server/auth/client-address";

beforeEach(() => vi.stubEnv("ADDRESS_HASH_SECRET", "test key"));
afterEach(() => vi.unstubAllEnvs());

it("trusts only the entry added by the nearest proxy", () => {
  const from = (value?: string) => clientAddress(new Headers(value ? { "x-forwarded-for": value } : {}));
  expect(from("203.0.113.7")).toBe("203.0.113.7");
  expect(from("1.1.1.1, 203.0.113.7")).toBe("203.0.113.7");
  expect(from("not an address")).toBeNull();
  expect(from()).toBeNull();
});

it.each([
  ["another address in the same /64", "2001:db8:1:2:ffff:ffff:ffff:ffff", "2001:db8:1:2::1", true],
  ["the same network written in full", "2001:0DB8:0001:0002:0000:0000:0000:0001", "2001:db8:1:2::1", true],
  ["zeros compressed inside the network part", "2001:db8::1", "2001:db8:0:0:5::9", true],
  ["zeros compressed at the start", "::1", "0:0:0:0:9::", true],
  ["the next /64", "2001:db8:1:3::1", "2001:db8:1:2::1", false],
  ["an IPv4 address inside IPv6", "::ffff:203.0.113.7", "203.0.113.7", true],
  ["the same in hexadecimal", "::ffff:cb00:7107", "203.0.113.7", true],
  ["the same written in full", "0:0:0:0:0:FFFF:203.0.113.7", "203.0.113.7", true],
  ["two IPv4 addresses inside IPv6", "::ffff:203.0.113.7", "::ffff:203.0.113.8", false],
  ["neighbouring IPv4 addresses", "203.0.113.7", "203.0.113.8", false],
])("counts %s correctly", (_name, one, other, same) => {
  expect(hashAddress(one) === hashAddress(other)).toBe(same);
});
