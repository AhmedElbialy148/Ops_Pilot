import "server-only";
import { createHash, randomBytes } from "node:crypto";

const START = "op_live_";
/** Enough to tell two keys apart, and far too little to guess the other 39 characters. */
const SHOWN = START.length + 4;

export type NewKey = {
  /** Goes to the owner once and is stored nowhere. */
  key: string;
  hash: string;
  prefix: string;
};

export function createKey(): NewKey {
  const key = START + randomBytes(32).toString("base64url");
  return { key, hash: hashKey(key), prefix: key.slice(0, SHOWN) };
}

/** A plain hash is enough: nobody can try all keys of 256 random bits. */
export const hashKey = (key: string) => createHash("sha256").update(key).digest("hex");

/** The key in an Authorization header, or null when that is not one of ours. */
export function keyFrom(headers: Headers): string | null {
  return /^bearer +(op_live_[\w-]{43})$/i.exec(headers.get("authorization") ?? "")?.[1] ?? null;
}
