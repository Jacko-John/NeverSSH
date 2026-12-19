/** Resolve the transport before applying access rules, without launching an adapter. */
import { processAddress, type Config, type ProcessTarget, type SshTarget } from "../config";
import { ToolError } from "../errors";
import { isLocalHost, resolveLocalTarget } from "./local";
import { resolveSshTarget, type ResolvedSshTarget } from "./openssh";

export type ResolvedTarget = ResolvedSshTarget | ReturnType<typeof resolveLocalTarget> | {
  kind: "process"; target: SshTarget; endpoint: { host: string; user: null; port: null };
  key: string; spec: ProcessTarget; alias: string; name: string | undefined; selector?: string;
};

export async function resolveTarget(config: Config, target: SshTarget, signal?: AbortSignal): Promise<ResolvedTarget> {
  if (isLocalHost(target.host, config.local)) return resolveLocalTarget(target);
  const host = target.host.toLowerCase();
  const address = processAddress(host);
  if (!address) return resolveSshTarget(config, target, signal);
  const { alias, name } = address;
  const spec = Object.hasOwn(config.targets, alias) ? config.targets[alias] : undefined;
  if (!spec || spec.discover !== (name !== undefined)) {
    throw new ToolError("INVALID_PROCESS_TARGET", 'Use an adapter address from host(action="list").');
  }
  if (target.user !== undefined || target.port !== undefined) {
    throw new ToolError("INVALID_PROCESS_TARGET", "Omit user and port for a configured process target.");
  }
  return { kind: "process", target, endpoint: { host, user: null, port: null }, key: `host:${host}`, spec, alias, name };
}
