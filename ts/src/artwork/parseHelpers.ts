/** Shared strict JSON field parsers for `efdp-artwork/v1` validators. */
import { ArtworkContractError } from "./contract.js";

export const HEX64 = /^[a-f0-9]{64}$/;
export const COMMIT40 = /^[a-f0-9]{40}$/;
export const MD5_HEX = /^[A-Fa-f0-9]{32}$/;

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function assertSafeObjectKey(key: string, label: string): void {
  if (FORBIDDEN_KEYS.has(key)) {
    throw new ArtworkContractError(`${label} 包含非法保留键 ${key}`);
  }
}

export function assertAllowedKeys(
  obj: Record<string, unknown>,
  allowed: readonly string[],
  label: string,
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(obj)) {
    assertSafeObjectKey(key, label);
    if (!allowedSet.has(key)) {
      throw new ArtworkContractError(`${label} 包含未声明的多余字段 ${key}`);
    }
  }
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function asRecord(value: unknown, label: string): Record<string, unknown> {
  if (!isRecord(value)) throw new ArtworkContractError(`${label} 缺失或不是对象`);
  return value;
}

export function field(obj: Record<string, unknown>, key: string, label: string): unknown {
  if (!Object.hasOwn(obj, key)) {
    throw new ArtworkContractError(`${label} 缺少字段 ${key}`);
  }
  return obj[key];
}

export function nonEmptyString(obj: Record<string, unknown>, key: string, label: string): string {
  const v = field(obj, key, label);
  if (typeof v !== "string" || v.length === 0) {
    throw new ArtworkContractError(`${label}.${key} 必须是非空字符串`);
  }
  return v;
}

export function hex64(obj: Record<string, unknown>, key: string, label: string): string {
  const v = nonEmptyString(obj, key, label);
  if (!HEX64.test(v)) {
    throw new ArtworkContractError(`${label}.${key} 必须是 64 位小写 SHA-256 摘要`);
  }
  return v;
}

export function intRange(
  obj: Record<string, unknown>,
  key: string,
  label: string,
  min: number,
  max: number = Number.MAX_SAFE_INTEGER,
): number {
  const v = field(obj, key, label);
  if (typeof v !== "number" || !Number.isSafeInteger(v) || v < min || v > max) {
    throw new ArtworkContractError(`${label}.${key} 必须是 [${min}, ${max}] 范围内的整数`);
  }
  return v;
}

export function boolField(obj: Record<string, unknown>, key: string, label: string): boolean {
  const v = field(obj, key, label);
  if (typeof v !== "boolean") {
    throw new ArtworkContractError(`${label}.${key} 必须是布尔值`);
  }
  return v;
}

export function parseHexMap(
  value: unknown,
  label: string,
  requireNonEmpty: boolean,
): Record<string, string> {
  const rec = asRecord(value, label);
  const entries = Object.entries(rec);
  if (requireNonEmpty && entries.length === 0) {
    throw new ArtworkContractError(`${label} 不能为空`);
  }
  const out: Record<string, string> = Object.create(null) as Record<string, string>;
  for (const [k, v] of entries) {
    assertSafeObjectKey(k, label);
    if (typeof v !== "string" || !HEX64.test(v)) {
      throw new ArtworkContractError(`${label}.${k} 必须是 64 位小写 SHA-256 摘要`);
    }
    out[k] = v;
  }
  return out;
}
