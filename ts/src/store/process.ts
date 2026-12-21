/**
 * Shared process liveness, start-time, and Linux PID-namespace helpers for
 * cross-process store locks, read leases, and transaction-intent records.
 */

import { readFileSync, readlinkSync } from "node:fs";

export interface ProcessNamespaceContext {
  bootId: string;
  pidNs: string;
}

export interface ProcessIdentity {
  pid: number;
  startTime: string | null;
  bootId: string | null;
  pidNs: string | null;
}

/**
 * Whether a process id is currently alive. Signal 0 checks existence without
 * touching the process; EPERM means it exists but belongs to another user.
 */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/**
 * Start-time token of `pid` on Linux (`/proc/<pid>/stat` field 22), used to
 * tell a recycled PID apart from the process that wrote a lock or lease.
 * Returns `null` on other platforms or when procfs is unreadable.
 */
export function processStartTime(pid: number): string | null {
  if (process.platform !== "linux" || !Number.isInteger(pid) || pid <= 0) {
    return null;
  }
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const close = stat.lastIndexOf(")");
    if (close < 0) return null;
    // After ") ", field 3 (state) is index 0, so field 22 (starttime) is index 19.
    const fields = stat.slice(close + 2).trim().split(/\s+/);
    const token = fields[19];
    return token && /^\d+$/.test(token) ? token : null;
  } catch {
    return null;
  }
}

/**
 * Boot and PID-namespace identity on Linux, used so PID-recycling checks only
 * compare PIDs within the exact same kernel boot and PID namespace.
 */
export function processNamespaceContext(): ProcessNamespaceContext | null {
  if (process.platform !== "linux") return null;
  try {
    const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
    const pidNs = readlinkSync("/proc/self/ns/pid").trim();
    return bootId && pidNs ? { bootId, pidNs } : null;
  } catch {
    return null;
  }
}

/** Capture the current process's PID, start time, and namespace identity. */
export function currentProcessIdentity(): ProcessIdentity {
  const ns = processNamespaceContext();
  return {
    pid: process.pid,
    startTime: processStartTime(process.pid),
    bootId: ns?.bootId ?? null,
    pidNs: ns?.pidNs ?? null,
  };
}

/**
 * Whether `identity` was recorded in the exact same `(bootId, pidNs)` kernel
 * namespace as the current process (or both `null` on non-Linux hosts).
 */
export function isSameProcessNamespace(
  identity: Pick<ProcessIdentity, "bootId" | "pidNs">,
): boolean {
  const current = processNamespaceContext();
  const curBoot = current?.bootId ?? null;
  const curPidNs = current?.pidNs ?? null;
  return identity.bootId === curBoot && identity.pidNs === curPidNs;
}

/**
 * Conservative liveness check: returns `true` ONLY when `identity` belongs to
 * the exact same namespace AND the PID is positively gone or recycled.
 * Cross-namespace records always return `false`.
 */
export function isProcessIdentityDead(identity: ProcessIdentity): boolean {
  if (!isSameProcessNamespace(identity)) return false;
  if (!processAlive(identity.pid)) return true;
  if (identity.startTime !== null) {
    const currentStart = processStartTime(identity.pid);
    if (currentStart !== null && currentStart !== identity.startTime) {
      return true;
    }
  }
  return false;
}
