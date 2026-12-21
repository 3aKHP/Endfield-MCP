/**
 * Shared process liveness, start-time, and Linux PID-namespace helpers for
 * cross-process store locks, read leases, and transaction-intent records.
 *
 * Reuses the low-level OS probes from `../utils/process.js` rather than
 * duplicating them.
 */

import {
  processAlive,
  processNamespaceContext,
  processStartTime,
  type ProcessNamespaceContext,
} from "../utils/process.js";

export {
  processAlive,
  processNamespaceContext,
  processStartTime,
  type ProcessNamespaceContext,
};

export interface ProcessIdentity {
  pid: number;
  startTime: string | null;
  bootId: string | null;
  pidNs: string | null;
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
