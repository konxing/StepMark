import { createHash } from "node:crypto";

function normalize(value: unknown, depth: number): unknown {
  if (depth > 64) throw new RangeError("JSON_TOO_DEEP");
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new RangeError("NON_FINITE_NUMBER");
    return value;
  }
  if (Array.isArray(value)) return value.map((entry) => normalize(entry, depth + 1));
  if (typeof value === "object" && value !== null) {
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) throw new RangeError("UNSERIALIZABLE_VALUE");
    const result: Record<string, unknown> = {};
    for (const key of Object.keys(value).sort()) {
      if (["__proto__", "constructor", "prototype"].includes(key)) {
        throw new RangeError("RESERVED_JSON_KEY");
      }
      const child = (value as Record<string, unknown>)[key];
      if (child === undefined) throw new RangeError("UNSERIALIZABLE_VALUE");
      result[key] = normalize(child, depth + 1);
    }
    return result;
  }
  throw new RangeError("UNSERIALIZABLE_VALUE");
}

export function canonicalJsonText(value: unknown): string {
  return JSON.stringify(normalize(value, 0));
}

export function sha256Text(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}
