// The filtering rules in isolation, including the cases that are hard to provoke against a real daemon.
import test from "node:test";
import assert from "node:assert/strict";
import { ProjectIndex, filterOutbound, checkInbound, createPath, type Viewer } from "../src/team.ts";

const jay: Viewer = { isOwner: () => false, canSee: (r) => r === "/w/shared" };
const seeded = () => {
  const ix = new ProjectIndex();
  ix.learn({ projectId: "prj_s", projectRootPath: "/w/shared" });
  ix.learn({ projectId: "prj_p", projectRootPath: "/w/private" });
  ix.learn({ projectId: "prj_n", projectRootPath: "/w/private/nested" });
  ix.learn({ id: "wks_p", projectId: "prj_p", projectRootPath: "/w/private", workspaceDirectory: "/wt/private-branch" });
  ix.learn({ id: "chat-p", provider: "claude", cwd: "/w/private", workspaceId: "wks_p" });
  return ix;
};

test("live pushes about hidden projects are dropped: chats, terminals, worktrees, nested folders, unknown chats", () => {
  const ix = seeded();
  for (const m of [
    { type: "agent_stream", payload: { agentId: "chat-p", event: { type: "timeline" } } },
    { type: "agent_stream", payload: { agentId: "never-seen", event: {} } },
    { type: "agent_permission_request", payload: { agentId: "chat-p", request: {} } },
    { type: "terminals_changed", payload: { cwd: "/wt/private-branch/src", terminals: [] } },
    { type: "terminals_changed", payload: { cwd: "/w/private/nested", terminals: [] } },
    { type: "workspace_update", payload: { kind: "remove", id: "wks_p" } },
  ]) assert.equal(filterOutbound(m, ix, jay), null, JSON.stringify(m));
  assert.ok(filterOutbound({ type: "terminals_changed", payload: { cwd: "/w/shared/src", terminals: [] } }, ix, jay));
});

test("machine-wide information (providers, models, server status) is never hidden", () => {
  const ix = seeded();
  for (const m of [
    { type: "providers_snapshot_update", payload: { cwd: "/home/someone", entries: [{ provider: "claude", status: "ready" }] } },
    { type: "status", payload: { status: "server_info", serverId: "x" } },
  ]) assert.deepEqual(filterOutbound(m, ix, jay), m);
});

test("lists are trimmed, including history entries and schedules that point at hidden chats", () => {
  const ix = seeded();
  const out = filterOutbound({ type: "schedule/list/response", payload: { requestId: "r", schedules: [{ id: "1", target: { type: "agent", agentId: "chat-p" } }, { id: "2", target: { type: "new-agent", config: { cwd: "/w/shared" } } }] } }, ix, jay)!;
  assert.deepEqual((out.payload as any).schedules.map((s: any) => s.id), ["2"]);
});

test("requests aimed at a hidden project are refused; shared ones pass; creating over someone's folder is refused", () => {
  const ix = seeded();
  assert.match(checkInbound({ type: "send_agent_message_request", agentId: "chat-p" }, ix, jay)!, /not shared/);
  assert.match(checkInbound({ type: "fetch_workspace", workspaceId: "wks_p" }, ix, jay)!, /not shared/);
  assert.match(checkInbound({ type: "open_project_request", cwd: "/w/private/" }, ix, jay)!, /someone else/);
  assert.equal(checkInbound({ type: "open_project_request", cwd: "/w/shared" }, ix, jay), null);
  assert.equal(checkInbound({ type: "open_project_request", cwd: "/w/brand-new" }, ix, jay), null);
  assert.equal(createPath({ parentPath: "/w/", name: "x" }), "/w/x");
});
