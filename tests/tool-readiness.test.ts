import { it } from "node:test";
import { getEventListeners } from "node:events";
import { ServerManager } from "../src/server-manager.js";
import { DEFAULT_TOOL_WAIT_MS, ServerReadiness, toolTargets } from "../src/tool-readiness.js";
import { reachedServerNames, resolveAllServerNamespaceIds } from "../src/tool-namespace.js";
import assert from "node:assert/strict";
import type { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { DEFAULT_SETTINGS } from "../src/session-lifecycle.js";
import { ToolBridge } from "../src/tool-bridge.js";
import { createMockExtension } from "./helpers/mock-extension.js";

it("a direct tool selected before recovery dispatches once on the refreshed client (#324)", async () => {
  const pi = createMockExtension();
  const bridge = new ToolBridge(DEFAULT_SETTINGS, pi.api);
  const calls: string[] = [];
  const client = (tag: string) => ({
    listTools: async () => ({ tools: [{ name: "echo", inputSchema: { type: "object" } }] }),
    callTool: async () => {
      calls.push(tag);
      return { content: [{ type: "text", text: "hello" }] };
    },
  }) as unknown as Client;
  await bridge.refreshTools("srv", client("old"));
  // Pi picks the tool object before emitting tool_call.
  const selected = pi.tools.get("mcp_srv_echo");
  bridge.deactivateServer("srv");
  await bridge.refreshTools("srv", client("new"));
  await selected.execute("c", {});
  assert.deepEqual(calls, ["new"]);
  bridge.removeServerTools("srv");
  await bridge.refreshTools("srv", client("other endpoint"));
  await assert.rejects(selected.execute("c", {}), /no longer available/);
  assert.deepEqual(calls, ["new"]);
});

function managerWith(...names: string[]): ServerManager {
  const manager = new ServerManager({ settings: DEFAULT_SETTINGS, mcpServers: {} });
  for (const name of names) {
    manager.setServer(name, { command: "node", args: [], lifecycle: "lazy", transport: "stdio" });
  }
  return manager;
}

it("maps codemode identifiers, aliases, overlapping namespace stems and exact tool names", () => {
  const peers = ["my-srv", "my_srv", "docs", "docs_full", "plain-api"];
  const ids = resolveAllServerNamespaceIds("work", peers);
  const words = (input: string[]) => [...reachedServerNames("work", peers, input,
    (word) => word === "work_my_srv_run_hash" ? "my-srv" : undefined,
  )];
  const dashed = ids.get("my-srv")!;
  assert.notEqual(dashed.name, "work_my_srv");
  assert.deepEqual(words([dashed.name, dashed.name + "_run"]), ["my-srv"]);
  assert.deepEqual(words(["work_my_srv_run_hash"]), ["my-srv"]);
  assert.deepEqual(words(["work_my_srv", "work_docs_full_read"]), ["my_srv", "docs_full"]);
  assert.deepEqual(words(["plain_api", "mcp__docs"]), ["plain-api", "docs"]);
  assert.deepEqual(words(["unrelated", "work_docs2", "work_my_srv2"]), []);
});

it("distinguishes tool reach, targeted resources, owner and older tools without reachesTools", async () => {
  const pi = createMockExtension();
  const bridge = new ToolBridge(DEFAULT_SETTINGS, pi.api);
  const manager = managerWith("one", "two");
  const targets = (toolName: string, input: Record<string, unknown> = {}) => toolTargets(
    pi.api, manager, bridge, { type: "tool_call", toolName, toolCallId: "t", input },
  );
  const add = (name: string, reach?: (input: Record<string, unknown>) => readonly string[] | "all") => {
    pi.tools.set(name, { name, description: "", reachesTools: reach,
      execute: async () => ({ content: [{ type: "text", text: "" }] }) });
  };
  add("codemode", ({ script }) => script === "search" ? "all" : ["mcp_two_lookup"]);
  add("tool_search");
  add("custom", () => { throw new Error("extension callback failed"); });
  assert.deepEqual(targets("custom"), new Set());
  assert.deepEqual(targets("mcp_list_resources", null as unknown as Record<string, unknown>), new Set());
  assert.deepEqual(targets("mcp_read_resource", { server: 17 }), new Set());
  assert.equal(targets("codemode", { script: "search" }), "all");
  assert.deepEqual(targets("codemode"), new Set(["two"]));
  assert.deepEqual(targets("tool_search"), new Set());
  assert.deepEqual(targets("mcp_read_resource", { server: "two" }), new Set(["two"]));
  assert.deepEqual(targets("mcp_list_resources", { server: "one" }), new Set(["one"]));
  assert.equal(targets("mcp_list_resources"), "all");
  assert.deepEqual(targets("mcp_connect", { name: "one" }), new Set());
  await bridge.refreshTools("one", {
    listTools: async () => ({ tools: [{ name: "lookup", inputSchema: { type: "object" } }] }),
  } as unknown as Client);
  bridge.deactivateServer("one");
  assert.deepEqual(targets("mcp_one_lookup"), new Set(["one"]));
  assert.deepEqual(targets("mcp_one_unknown"), new Set());
  for (const server of manager.getAllServers()) assert.equal(server.state, "stopped");
});

it("waits only for selected current attempts and releases every observer on stop", async () => {
  const gate = new ServerReadiness();
  const manager = managerWith("one", "two", "late");
  const [one, two, late] = manager.getAllServers();
  const finishOld = gate.begin(one!);
  const finishTwo = gate.begin(two!);
  let oneDone = false;
  let allDone = false;
  const oneWait = gate.wait(new Set(["one"])).then(() => { oneDone = true; });
  const allWait = gate.wait("all").then(() => { allDone = true; });
  await gate.wait(new Set(["unrelated"]));
  const finishNew = gate.begin(one!);
  const finishLate = gate.begin(late!);
  finishOld();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(oneDone, false);
  gate.stop(one);
  await oneWait;
  assert.equal(allDone, false);
  finishNew();
  finishTwo();
  await allWait;
  assert.equal(gate.pending, true, "new server did not extend an earlier wait");
  finishLate();
  assert.equal(gate.pending, false);
});

it("bounds repeated handoffs with one budget and removes abort listeners on every exit", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const gate = new ServerReadiness();
  const server = managerWith("one").getServer("one")!;
  const abort = new AbortController();
  const timed = new AbortController();
  const listeners = (ctl: AbortController) => getEventListeners(ctl.signal, "abort").length;
  gate.begin(server);
  const first = gate.wait("all", abort.signal);
  let expired = false;
  const bounded = gate.wait("all", timed.signal).then(() => { expired = true; });
  assert.equal(listeners(abort), 1);
  abort.abort();
  await first;
  await gate.wait("all", abort.signal);
  assert.equal(listeners(abort), 0);
  t.mock.timers.tick(DEFAULT_TOOL_WAIT_MS - 1);
  const finish = gate.begin(server);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(expired, false);
  t.mock.timers.tick(1);
  await bounded;
  assert.equal(listeners(timed), 0);
  assert.equal(gate.pending, true, "a tool timeout does not cancel the connection");
  const stay = new AbortController();
  const last = gate.wait("all", stay.signal);
  finish();
  await last;
  assert.equal(listeners(stay), 0);
});

it("uses the shortest effective request limit among matched servers only", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const gate = new ServerReadiness();
  const manager = managerWith("short", "default", "other");
  const short = manager.getServer("short")!;
  const other = manager.getServer("other")!;
  short.config.requestTimeoutMs = 80;
  other.config.requestTimeoutMs = 10;
  for (const server of manager.getAllServers()) gate.begin(server);
  const done: string[] = [];
  const both = gate.wait(new Set(["short", "default"]), undefined, 100).then(() => done.push("both"));
  const one = gate.wait(new Set(["default"]), undefined, 100).then(() => done.push("one"));
  t.mock.timers.tick(79);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.deepEqual(done, []);
  t.mock.timers.tick(1);
  await both;
  assert.deepEqual(done, ["both"]);
  t.mock.timers.tick(20);
  await one;
  assert.deepEqual(done, ["both", "one"]);
});

it("a failed attempt releases tools without throwing, retrying or starting a lazy peer", async (t) => {
  const manager = managerWith("one", "idle");
  const transport = t.mock.method(manager, "createTransport", () => { throw new Error("unavailable"); });
  await manager.waitForInFlight("all");
  assert.equal(transport.mock.callCount(), 0);
  const failed = manager.startServer("one", process.cwd());
  assert.equal(manager.hasInFlight, true);
  const waiting = manager.waitForInFlight("all");
  await assert.rejects(failed, /unavailable/);
  await waiting;
  assert.equal(transport.mock.callCount(), 1);
  assert.equal(manager.hasInFlight, false);
  assert.equal(manager.getServer("idle")?.state, "stopped");
});
