import { readFileSync, readlinkSync } from "node:fs";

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
 * tell a recycled PID (such as PID 1 after a container restart) apart from
 * the process that wrote a lease. Returns `null` on other platforms or when
 * procfs is unreadable.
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

export interface ProcessNamespaceContext {
  bootId: string;
  pidNs: string;
}

/**
 * Boot and PID-namespace identity on Linux, used so PID-recycling checks only
 * compare PIDs within the exact same kernel boot and PID namespace (never
 * across two containers sharing a snapshot volume).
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
