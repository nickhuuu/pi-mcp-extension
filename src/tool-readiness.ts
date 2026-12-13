/**
 * Read-only tool_call barrier. Starting and retrying connections stay with ServerManager.
 * Track instances, not names: replacing a registration must release old callers, not
 * make them follow an unrelated endpoint with the same name.
 */
import type { ExtensionAPI, ToolCallEvent } from "@earendil-works/pi-coding-agent";
import type { ManagedServer, ServerManager } from "./server-manager.js";
import { reportDiagnostic } from "./debug-log.js";
import type { ToolBridge } from "./tool-bridge.js";
import { MANAGEMENT_TOOL_NAMES } from "./tool-names.js";
import { reachedServerNames } from "./tool-namespace.js";

export const DEFAULT_TOOL_WAIT_MS = 5_000;
export type ToolTargets = "all" | ReadonlySet<string>;

export class ServerReadiness {
  private readonly flights = new Map<ManagedServer, symbol>();
  private readonly listeners = new Set<(server: ManagedServer) => void>();

  constructor(private readonly clock: Pick<typeof globalThis, "setTimeout" | "clearTimeout"> = globalThis) {}

  get pending(): boolean {
    return this.flights.size > 0;
  }

  /** A reconnect takes over the handoff's slot; a late finally cannot clear its successor. */
  begin(server: ManagedServer): () => void {
    const id = Symbol();
    this.flights.set(server, id);
    return () => {
      if (this.flights.get(server) === id) this.stop(server);
    };
  }

  stop(server: ManagedServer | undefined): void {
    if (!server || !this.flights.delete(server)) return;
    for (const notify of this.listeners) notify(server);
  }

  /** One snapshot and one deadline per call, even during retry/backoff or repeated recovery. */
  async wait(
    targets: ToolTargets, signal?: AbortSignal, requestTimeoutMs = DEFAULT_TOOL_WAIT_MS,
  ): Promise<void> {
    const waiting = new Set([...this.flights.keys()].filter((server) =>
      targets === "all" || targets.has(server.name),
    ));
    if (!waiting.size || signal?.aborted) return;

    // WHY: subscribing to the manager instead of racing a possibly hung attempt promise
    // lets a timed-out or cancelled call remove its subscription immediately.
    let finish!: () => void;
    const done = new Promise<void>((resolve) => { finish = () => resolve(); });
    const settled = (server: ManagedServer): void => {
      waiting.delete(server);
      if (!waiting.size) finish();
    };
    let budget = DEFAULT_TOOL_WAIT_MS;
    for (const server of waiting) {
      budget = Math.min(budget, server.config.requestTimeoutMs ?? requestTimeoutMs);
    }
    const timer = this.clock.setTimeout(finish, budget);
    this.listeners.add(settled);
    signal?.addEventListener("abort", finish, { once: true });
    try {
      await done;
    } finally {
      this.clock.clearTimeout(timer);
      signal?.removeEventListener("abort", finish);
      this.listeners.delete(settled);
    }
  }
}

function declaredReach(
  tool: ReturnType<ExtensionAPI["getAllTools"]>[number] | undefined,
  input: Record<string, unknown>,
): "all" | readonly string[] | undefined {
  if (!tool?.reachesTools) return undefined;
  try {
    const reach = tool.reachesTools(input);
    if (reach === "all" || (Array.isArray(reach) && reach.every((word) => typeof word === "string"))) {
      return reach;
    }
  } catch {
    // WHY: Pi treats hook exceptions as a blocked call. A third-party reach hint is
    // advisory; neither its error (which may contain input) nor the input belongs in logs.
    reportDiagnostic({ level: "info", event: "tools.reach_failed", message: "Skipping an unavailable tool reach hint." });
  }
  return [];
}

/** Only the declared reach, resource target or registered owner determines the wait set. */
export function toolTargets(
  pi: ExtensionAPI,
  manager: ServerManager,
  bridge: ToolBridge,
  { toolName, input }: ToolCallEvent,
): ToolTargets {
  if (!input || typeof input !== "object" || Array.isArray(input)) return new Set();
  const tool = pi.getAllTools?.().find((candidate) => candidate.name === toolName);
  const reach = declaredReach(tool, input);
  if (reach) {
    return reach === "all" ? reach : reachedServerNames(
      bridge.getToolPrefix(),
      manager.getAllServers().map((server) => server.name),
      reach,
      (name) => bridge.getToolOwner(name),
    );
  }
  if (toolName === MANAGEMENT_TOOL_NAMES.listResources || toolName === MANAGEMENT_TOOL_NAMES.readResource) {
    const server = "server" in input ? input.server : undefined;
    return server === undefined ? "all" : new Set(typeof server === "string" ? [server] : []);
  }
  const owner = bridge.getToolOwner(toolName);
  return new Set(owner === undefined ? [] : [owner]);
}
