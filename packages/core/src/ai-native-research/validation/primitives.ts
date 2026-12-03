import type { ResearchStage } from "../types.ts";

export type Obj = Record<string, unknown>;

export const MAX_ID_CHARS = 128;

export const DEFAULT_TOLERANCE = 1e-6;

export const ABILITY_CODES = ["thinking", "expression", "observation", "prediction"] as const;

export const STAGES: readonly ResearchStage[] = ["select", "predict", "score", "decide"];

export class Issue extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

const fail = (message: string): never => {
  throw new Issue("INVALID_PAYLOAD", message);
};

export const isObj = (value: unknown): value is Obj =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export const isFiniteNumber = (value: unknown): value is number =>
  typeof value === "number" && Number.isFinite(value);

export const isInt = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value);

export const isText = (value: unknown): value is string => typeof value === "string";

export const objectAt = (value: unknown, path: string): Obj => {
  if (!isObj(value)) throw new Issue("INVALID_PAYLOAD", `${path} must be an object`);
  return value;
};

export const arrayAt = (value: unknown, path: string): unknown[] => {
  if (!Array.isArray(value)) throw new Issue("INVALID_PAYLOAD", `${path} must be an array`);
  return value;
};

export const checkKeys = (obj: Obj, allowed: readonly string[], path: string): void => {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) {
      throw new Issue("INVALID_PAYLOAD", `unknown field ${key} in ${path}`);
    }
  }
};

export const strField = (obj: Obj, key: string, path: string): string => {
  const value = obj[key];
  if (!isText(value) || value.length === 0 || [...value].length > MAX_ID_CHARS) {
    throw new Issue("INVALID_PAYLOAD", `${path}.${key} must be a 1-128 char string`);
  }
  return value;
};

export const optStrField = (obj: Obj, key: string, path: string): string | null => {
  const value = obj[key];
  if (value === undefined || value === null) return null;
  if (!isText(value)) throw new Issue("INVALID_PAYLOAD", `${path}.${key} must be a string`);
  return value;
};

export const intField = (obj: Obj, key: string, path: string): number => {
  const value = obj[key];
  if (!isInt(value)) throw new Issue("INVALID_PAYLOAD", `${path}.${key} must be a safe integer`);
  return value;
};

export const optIntField = (obj: Obj, key: string, path: string): number | null => {
  const value = obj[key];
  if (value === undefined || value === null) return null;
  if (!isInt(value)) throw new Issue("INVALID_PAYLOAD", `${path}.${key} must be a safe integer`);
  return value;
};

export const numField = (obj: Obj, key: string, path: string): number => {
  const value = obj[key];
  if (!isFiniteNumber(value)) throw new Issue("INVALID_PAYLOAD", `${path}.${key} must be finite`);
  return value;
};

export const optNumField = (obj: Obj, key: string, path: string): number | null => {
  const value = obj[key];
  if (value === undefined || value === null) return null;
  if (!isFiniteNumber(value)) throw new Issue("INVALID_PAYLOAD", `${path}.${key} must be finite`);
  return value;
};

export const boolField = (obj: Obj, key: string, path: string): boolean => {
  const value = obj[key];
  if (typeof value !== "boolean") {
    throw new Issue("INVALID_PAYLOAD", `${path}.${key} must be a boolean`);
  }
  return value;
};

export const optBoolField = (obj: Obj, key: string, path: string): boolean | null => {
  const value = obj[key];
  if (value === undefined || value === null) return null;
  if (typeof value !== "boolean") {
    throw new Issue("INVALID_PAYLOAD", `${path}.${key} must be a boolean`);
  }
  return value;
};

export const distribution = (value: unknown, length: number, path: string): number[] => {
  const list = arrayAt(value, path);
  if (list.length !== length) throw new Issue("INVALID_PAYLOAD", `${path} must have ${length} entries`);
  let total = 0;
  const out: number[] = [];
  for (const [index, entry] of list.entries()) {
    if (!isFiniteNumber(entry) || entry < 0) {
      throw new Issue("INVALID_PAYLOAD", `${path}[${index}] must be finite and non-negative`);
    }
    total += entry;
    out.push(entry);
  }
  if (Math.abs(total - 1) > DEFAULT_TOLERANCE) {
    throw new Issue("INVALID_PAYLOAD", `${path} must sum to 1 within ${DEFAULT_TOLERANCE}`);
  }
  return out;
};

export const levelField = (obj: Obj, key: string, path: string): number => {
  const value = intField(obj, key, path);
  if (value < 0 || value > 4) throw new Issue("INVALID_PAYLOAD", `${path}.${key} must be 0-4`);
  return value;
};

export const thresholds = (value: unknown, path: string): readonly number[] => {
  const list = arrayAt(value, path);
  if (list.length !== 4) throw new Issue("INVALID_PAYLOAD", `${path} must have 4 entries`);
  const out: number[] = [];
  for (const [index, entry] of list.entries()) {
    if (!isFiniteNumber(entry)) throw new Issue("INVALID_PAYLOAD", `${path}[${index}] must be finite`);
    if (index > 0 && entry <= (out[index - 1] as number)) {
      throw new Issue("INVALID_PAYLOAD", `${path} must be strictly increasing`);
    }
    out.push(entry);
  }
  return out;
};
