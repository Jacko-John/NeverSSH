/** Loads optional local settings; targets are discovered or supplied at connection time. */
import { readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { isAbsolute, join, resolve } from "node:path";
import { z } from "zod";

export const cleanString = z.string().min(1).refine((value) => !value.includes("\0"), "NUL is not allowed");
export const MAX_HOST_ALIASES = 4096;

/**
 * Shape checks use refine rather than regex: a regex constraint is published as the JSON Schema
 * `pattern` keyword, which some model providers reject with a 400. Validation is unchanged.
 */
const shaped = (schema: z.ZodString, expression: RegExp, message: string) =>
  schema.refine((value) => expression.test(value), message);

// A slash is outside the SSH host grammar. Adding an adapter can never redirect
// a bare name, including hosts matched by wildcards or absent from discovery.
export const PROCESS_PREFIX = "process/";
export const MAX_DISCOVERY_ADAPTERS = 8;
const hostName = /^[a-zA-Z0-9_:[\]][a-zA-Z0-9_.:[\]%-]*$/;
export const sshHostField = shaped(cleanString.max(255), hostName, "Use a host alias, hostname or IP");
const MAX_ADAPTER_ID_LENGTH = 128;
const MAX_PROVIDER_LENGTH = 255 - 1 - MAX_ADAPTER_ID_LENGTH;
const adapterId = /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/;
export const adapterIdField = shaped(cleanString.max(MAX_ADAPTER_ID_LENGTH), adapterId, "Invalid adapter host ID");
const adapterName = /^[\p{L}\p{N}_][\p{L}\p{N}_.-]*$/u;
export const adapterNameField = shaped(cleanString.max(96), adapterName, "Invalid adapter host name");

/** Only fixed targets use the reserved process/ namespace. Bare names always retain SSH routing. */
export function processAddress(host: string) {
  const slash = host.indexOf("/");
  if (slash < 0) return undefined;
  const alias = host.slice(0, slash);
  const name = host.slice(slash + 1);
  if (alias.toLowerCase() === "process") return { alias: name, name: undefined };
  return { alias, name };
}

function addressField(expression: RegExp, nameExpression: RegExp, message: string) {
  return cleanString.max(255).refine(value => {
    const address = processAddress(value);
    if (!address) return expression.test(value);
    if (!expression.test(address.alias)) return false;
    if (address.name === undefined) return true;
    return address.name.length <= MAX_ADAPTER_ID_LENGTH && nameExpression.test(address.name);
  }, message);
}

export const hostField = addressField(hostName, adapterName, "Use a host name, IP, local or an adapter/name from host list.");
export const userField = shaped(cleanString.max(255), /^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/, "Use an SSH login name");
export const portField = z.number().int().min(1).max(65535);

/** Share connection validation between MCP calls and direct CLI diagnostics. */
export const connectSchema = z.strictObject({
  host: hostField,
  user: userField.optional(),
  port: portField.optional(),
  timeout_seconds: z.number().min(1).max(180).default(60),
});

const hostGlob = /^[a-zA-Z0-9_*?.:[\]%-]+$/;
const addressPattern = addressField(hostGlob, /^[\p{L}\p{N}_*?.-]+$/u, "Use a host pattern with optional * and ?");
// Provider-scoped rules written with the previous process/ prefix still apply.
const hostPattern = z.preprocess(value => typeof value === "string" && /^process\/[^/]+\//i.test(value)
  ? value.slice(PROCESS_PREFIX.length) : value, addressPattern);

const accessRuleObject = z.strictObject({
  host: hostPattern,
  user: cleanString.max(255).optional(),
  port: portField.optional(),
});

const accessRule = z.union([
  hostPattern.transform((host): { host: string; user?: string | undefined; port?: number | undefined } => ({ host })),
  accessRuleObject,
]);

export type AccessRule = z.output<typeof accessRule>;

// Only the trusted config can supply an executable or arguments. MCP callers select a name.
const processTarget = z.strictObject({
  type: z.literal("process"),
  discover: z.boolean().default(false),
  command: cleanString.max(4096).refine(value => value.trim().length > 0, "Expected an executable"),
  args: z.array(z.string().max(16384).refine(value => !value.includes("\0"), "NUL is not allowed"))
    .max(256).default(() => []),
});
// Only the CLI can register a bundled provider. JSON configuration stays strict.
export type ProcessTarget = z.output<typeof processTarget> & { builtin?: "inspire" };

const processAliasField = sshHostField.max(255 - PROCESS_PREFIX.length).refine(
  name => !/^(?:local|__proto__|(?:ws|conn|task)_[a-f0-9]{8})$/i.test(name),
  "Use a process alias other than local, __proto__ or a reserved handle",
);
// z.record omits __proto__. Reject it before parsing so a declaration cannot disappear.
const targetsField = z.preprocess((value, ctx) => {
  if (typeof value === "object" && value && Object.hasOwn(value, "__proto__")) {
    ctx.addIssue({ code: "custom", message: "Invalid process alias __proto__" });
  }
  return value;
}, z.record(processAliasField, processTarget))
  .refine(entries => Object.keys(entries).length <= MAX_HOST_ALIASES, "Too many process targets")
  .refine(entries => Object.values(entries).filter(spec => spec.discover).length <= MAX_DISCOVERY_ADAPTERS,
    "Too many discovery adapters")
  .refine(entries => Object.entries(entries).every(([name, spec]) => !spec.discover || name.length <= MAX_PROVIDER_LENGTH),
    `Discovery aliases cannot exceed ${MAX_PROVIDER_LENGTH} characters`)
  .refine(entries => !Object.entries(entries).some(([name, spec]) => spec.discover && name.toLowerCase() === "process"),
    "The process/ namespace is reserved for fixed targets")
  .refine(entries => {
    const names = Object.keys(entries);
    return new Set(names.map(name => name.toLowerCase())).size === names.length;
  }, "Process aliases must be unique ignoring case")
  .transform(entries => Object.fromEntries(Object.entries(entries).map(([name, spec]) => [name.toLowerCase(), spec])));

export const DEFAULT_PROFILE_RULES = ["~/.neverssh/AGENTS.md"];
export const DEFAULT_PROFILE_SKILLS = ["~/.neverssh/skills"];

const profileObject = z.strictObject({
  enabled: z.boolean().default(true),
  rules: z.array(cleanString.max(4096)).max(16).default(() => [...DEFAULT_PROFILE_RULES]),
  skills: z.array(cleanString.max(4096)).max(16).default(() => [...DEFAULT_PROFILE_SKILLS]),
});

const profileField = z.union([
  z.boolean().transform((enabled) => ({
    enabled,
    rules: [...DEFAULT_PROFILE_RULES],
    skills: [...DEFAULT_PROFILE_SKILLS],
  })),
  profileObject,
]).default(() => ({
  enabled: false,
  rules: [...DEFAULT_PROFILE_RULES],
  skills: [...DEFAULT_PROFILE_SKILLS],
}));

const BYTE_UNITS: Record<string, number> = {
  b: 1,
  k: 1024, kb: 1024, kib: 1024,
  m: 1024 ** 2, mb: 1024 ** 2, mib: 1024 ** 2,
  g: 1024 ** 3, gb: 1024 ** 3, gib: 1024 ** 3,
  t: 1024 ** 4, tb: 1024 ** 4, tib: 1024 ** 4,
};

function parseByteSize(value: number | string, min: number, max: number): number | undefined {
  let bytes: number;
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value)) return undefined;
    bytes = value;
  } else {
    const match = /^\s*(\d+(?:\.\d+)?)\s*(b|k|kb|kib|m|mb|mib|g|gb|gib|t|tb|tib)\s*$/i.exec(value);
    if (!match) return undefined;
    bytes = Math.round(Number(match[1]) * BYTE_UNITS[match[2]!.toLowerCase()]!);
  }
  return Number.isSafeInteger(bytes) && bytes >= min && bytes <= max ? bytes : undefined;
}

function byteSize(min: number, max: number, fallback: number) {
  return z.union([z.number(), z.string()])
    .transform((value, ctx) => {
      const parsed = parseByteSize(value, min, max);
      if (parsed === undefined) {
        ctx.addIssue({
          code: "custom",
          message: `Expected an integer byte count or size string (e.g. "4MB", "64GB") between ${min} and ${max} bytes`,
        });
        return z.NEVER;
      }
      return parsed;
    })
    .default(fallback);
}

export const configSchema = z.strictObject({
  version: z.literal(1).default(1),
  local: z.boolean().default(false),
  targets: targetsField.default(() => ({})),
  profile: profileField,
  allow: z.array(accessRule).max(1000).optional(),
  deny: z.array(accessRule).max(1000).default(() => []),
  destructiveHints: z.boolean().default(true),
  // Advanced optional settings; defaults cover typical usage.
  sshConfig: cleanString.optional(),
  // Empty roots allow any absolute transfer path; nonempty roots restrict local access.
  localTransferRoots: z.array(cleanString).default(() => []),
  compression: z.boolean().default(true),
  maxFileBytes: byteSize(1024, 8 * 1024 * 1024, 4 * 1024 * 1024),
  maxTransferBytes: byteSize(1024, Number.MAX_SAFE_INTEGER, 64 * 1024 * 1024 * 1024),
  transferTimeoutSeconds: z.number().int().min(1).max(86400).default(3600),
  maxTaskOutputBytes: byteSize(1024, Number.MAX_SAFE_INTEGER, 64 * 1024 * 1024),
  maxArchiveBytes: byteSize(1024, Number.MAX_SAFE_INTEGER, 1024 * 1024 * 1024),
});

export type Config = z.output<typeof configSchema>;
export type SshTarget = { host: string; user?: string; port?: number };
export type Endpoint = { host: string; user: string | null; port: number | null };

/** Return the default user-level config location alongside ~/.neverssh/AGENTS.md and skills. */
export function defaultConfigPath(): string {
  return join(homedir(), ".neverssh", "config.json");
}

function expandHome(value: string): string {
  if (value === "~") return homedir();
  if (value.startsWith("~/")) return join(homedir(), value.slice(2));
  return value;
}

/** Keep home-relative paths portable until evaluated against the active HOME; resolve other relative paths from config dir. */
function resolveConfigPath(directory: string, value: string): string {
  if (value === "~" || value.startsWith("~/") || isAbsolute(value)) return value;
  return resolve(directory, value);
}

/** Resolves config-relative and home-relative local paths and verifies transfer roots without opening SSH connections. */
export async function loadConfig(filename = defaultConfigPath(), optional = false): Promise<Config> {
  const configPath = resolve(expandHome(filename));
  const source = await readFile(configPath, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (optional && error.code === "ENOENT") return "{}";
    throw error;
  });
  const config = configSchema.parse(JSON.parse(source));
  const directory = resolve(configPath, "..");
  for (const spec of Object.values(config.targets)) {
    if (spec.command.includes("/")) spec.command = resolve(directory, expandHome(spec.command));
  }
  if (config.sshConfig) {
    config.sshConfig = resolve(directory, expandHome(config.sshConfig));
    if (!(await stat(config.sshConfig)).isFile()) throw new Error("sshConfig must be a regular file");
  }
  config.profile.rules = config.profile.rules.map((entry) => resolveConfigPath(directory, entry));
  config.profile.skills = config.profile.skills.map((entry) => resolveConfigPath(directory, entry));
  config.localTransferRoots = await Promise.all(config.localTransferRoots.map(async (root) => {
    const canonical = await realpath(resolve(directory, expandHome(root)));
    if (!(await stat(canonical)).isDirectory()) throw new Error("Each localTransferRoot must be a directory");
    return canonical;
  }));
  return config;
}

/** Match * and ? with literal IPv6 brackets and case-sensitive login names. */
function matches(pattern: string, value: string, insensitive: boolean): boolean {
  const expression = [...pattern].map((character) => character === "*" ? ".*" : character === "?" ? "." : character.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("");
  return new RegExp(`^${expression}$`, insensitive ? "i" : "").test(value);
}

/** Apply deny-first rules to both the supplied alias and effective destination. */
export function targetAllowed(config: Config, target: SshTarget, endpoint: Endpoint): boolean {
  // Keep process/* policies effective for adapters with short public addresses.
  const adapter = endpoint.user === null && processAddress(target.host)?.name !== undefined;
  const match = (rule: AccessRule) =>
    (matches(rule.host, target.host, true) || matches(rule.host, endpoint.host, true) ||
      (adapter && matches(rule.host, PROCESS_PREFIX + target.host, true))) &&
    (rule.user === undefined || (endpoint.user !== null && matches(rule.user, endpoint.user, false))) &&
    (rule.port === undefined || rule.port === endpoint.port);
  return !config.deny.some(match) && (config.allow === undefined || config.allow.some(match));
}
