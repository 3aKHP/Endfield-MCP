/**
 * Strict per-subcommand CLI argument parser for `endfield-mcp artwork <cmd>`.
 *
 * Rejects unknown flags, flags unsupported by the chosen subcommand (such as
 * `sync --dry-run`), and unexpected positional arguments with `CliUsageError`
 * (mapped to exit code 2) before any filesystem or network side effects run.
 */
import { ARTWORK_VARIANTS, type ArtworkVariantName } from "./contract.js";

export type ArtworkCommandName =
  | "status"
  | "sync"
  | "import"
  | "rollback"
  | "export"
  | "verify"
  | "prune"
  | "help";

export const ARTWORK_CLI_USAGE = [
  "用法：endfield-mcp artwork <命令> [选项]",
  "  status                                    以 JSON 输出图片资产代际、配对状态、空间分账与租约状态",
  "  sync [--groups g1,g2] [--replace-groups]  从 GitHub Releases 同步图片资产",
  "       [--original] [--pin <tag> | --unpin] [--repo <owner/repo>] [--timeout <分钟>]",
  "  import <本地目录> [--groups g1,g2]        零网络导入本地图片资产包",
  "       [--replace-groups] [--original]",
  "  rollback                                  将当前图片代际回退至上一代",
  "  export <artwork_id> --out <路径>          校验并导出单张图片到本地文件",
  "       [--variant original|large|preview]",
  "  verify [--deep]                           校验清单、索引与已同步对象完整性",
  "  prune [--dry-run]                         安全回收过期代际与孤立对象",
  "  help                                      显示本帮助信息",
].join("\n");

export class CliUsageError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "CliUsageError";
  }
}

export interface ParsedArtworkArgs {
  command: ArtworkCommandName | null;
  positional: string[];
  help: boolean;
  groups?: string[];
  replaceGroups: boolean;
  original: boolean;
  pin?: string;
  unpin: boolean;
  out?: string;
  variant?: ArtworkVariantName;
  deep: boolean;
  dryRun: boolean;
  repo?: string;
  timeoutMinutes?: number;
}

interface SubcommandSpec {
  allowedFlags: ReadonlySet<string>;
  minPositional: number;
  maxPositional: number;
  missingPositionalMessage?: string;
}

const KNOWN_FLAGS = new Set<string>([
  "--groups",
  "--replace-groups",
  "--original",
  "--pin",
  "--unpin",
  "--out",
  "--variant",
  "--deep",
  "--dry-run",
  "--repo",
  "--timeout",
  "--json",
]);

const SUBCOMMAND_SPECS: Record<ArtworkCommandName, SubcommandSpec> = {
  help: { allowedFlags: new Set(), minPositional: 0, maxPositional: 0 },
  status: { allowedFlags: new Set(["--json"]), minPositional: 0, maxPositional: 0 },
  sync: {
    allowedFlags: new Set([
      "--groups",
      "--replace-groups",
      "--original",
      "--pin",
      "--unpin",
      "--repo",
      "--timeout",
    ]),
    minPositional: 0,
    maxPositional: 0,
  },
  import: {
    allowedFlags: new Set(["--groups", "--replace-groups", "--original"]),
    minPositional: 1,
    maxPositional: 1,
    missingPositionalMessage: "import 命令缺少 <本地目录> 参数",
  },
  rollback: { allowedFlags: new Set(), minPositional: 0, maxPositional: 0 },
  export: {
    allowedFlags: new Set(["--out", "--variant"]),
    minPositional: 1,
    maxPositional: 1,
    missingPositionalMessage: "export 命令必须提供 <artwork_id> 与 --out <路径>",
  },
  verify: { allowedFlags: new Set(["--deep"]), minPositional: 0, maxPositional: 0 },
  prune: { allowedFlags: new Set(["--dry-run"]), minPositional: 0, maxPositional: 0 },
};

const MAX_TIMEOUT_MINUTES = 24 * 60;

function isKnownCommand(value: string): value is ArtworkCommandName {
  return Object.prototype.hasOwnProperty.call(SUBCOMMAND_SPECS, value);
}

/** Parse and strictly validate CLI arguments for `endfield-mcp artwork`. */
export function parseArtworkCliArgs(argv: readonly string[]): ParsedArtworkArgs {
  const out: ParsedArtworkArgs = {
    command: null,
    positional: [],
    help: false,
    replaceGroups: false,
    original: false,
    unpin: false,
    deep: false,
    dryRun: false,
  };

  if (argv.length === 0) return out;
  const first = argv[0]!;
  if (first === "--help" || first === "-h" || first === "help") {
    out.command = "help";
    out.help = true;
    return out;
  }
  if (first.startsWith("-")) {
    throw new CliUsageError(`未知选项：${first}`);
  }
  if (!isKnownCommand(first)) {
    throw new CliUsageError(`未知子命令：${first}`);
  }

  out.command = first;
  const spec = SUBCOMMAND_SPECS[first];
  const rest = argv.slice(1);

  const requireValue = (flag: string, idx: number): string => {
    const val = rest[idx];
    if (!val || val.startsWith("-")) {
      throw new CliUsageError(`选项 ${flag} 缺少参数值`);
    }
    return val;
  };

  for (let i = 0; i < rest.length; i++) {
    const arg = rest[i]!;
    if (arg === "--help" || arg === "-h") {
      out.help = true;
      return out;
    }
    if (!arg.startsWith("-")) {
      out.positional.push(arg);
      continue;
    }
    if (!KNOWN_FLAGS.has(arg)) {
      throw new CliUsageError(`未知选项：${arg}`);
    }
    if (!spec.allowedFlags.has(arg)) {
      throw new CliUsageError(`子命令 ${first} 不支持选项：${arg}`);
    }

    if (arg === "--groups") {
      const raw = requireValue(arg, ++i);
      const parsed = raw.split(",").map((s) => s.trim()).filter(Boolean);
      if (parsed.length === 0) throw new CliUsageError("--groups 不能为空");
      out.groups = parsed;
    } else if (arg === "--replace-groups") {
      out.replaceGroups = true;
    } else if (arg === "--original") {
      out.original = true;
    } else if (arg === "--pin") {
      out.pin = requireValue(arg, ++i);
    } else if (arg === "--unpin") {
      out.unpin = true;
    } else if (arg === "--out") {
      out.out = requireValue(arg, ++i);
    } else if (arg === "--variant") {
      const val = requireValue(arg, ++i);
      if (!(ARTWORK_VARIANTS as readonly string[]).includes(val)) {
        throw new CliUsageError(`--variant 必须是 original、large 或 preview，收到：${val}`);
      }
      out.variant = val as ArtworkVariantName;
    } else if (arg === "--deep") {
      out.deep = true;
    } else if (arg === "--dry-run") {
      out.dryRun = true;
    } else if (arg === "--repo") {
      out.repo = requireValue(arg, ++i);
    } else if (arg === "--timeout") {
      const raw = requireValue(arg, ++i);
      const minutes = Number(raw);
      if (!Number.isFinite(minutes) || minutes <= 0 || minutes > MAX_TIMEOUT_MINUTES) {
        throw new CliUsageError(`--timeout 需要大于 0 且不超过 ${MAX_TIMEOUT_MINUTES} 的分钟数，收到：${raw}`);
      }
      out.timeoutMinutes = minutes;
    }
  }

  if (out.positional.length < spec.minPositional) {
    throw new CliUsageError(spec.missingPositionalMessage ?? `子命令 ${first} 缺少必需参数`);
  }
  if (out.positional.length > spec.maxPositional) {
    throw new CliUsageError(
      `子命令 ${first} 不接受多余的位置参数：${out.positional.slice(spec.maxPositional).join(" ")}`,
    );
  }
  if (out.pin && out.unpin) {
    throw new CliUsageError("--pin 与 --unpin 不能同时使用");
  }
  if (first === "export" && !out.out) {
    throw new CliUsageError("export 命令必须提供 <artwork_id> 与 --out <路径>");
  }

  return out;
}
