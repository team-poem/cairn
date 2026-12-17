import test from "node:test";
import assert from "node:assert/strict";
import { diagnoseMergeQueue, watchMergeQueue } from "./merge-queue-watchdog.mjs";

const minute = 60_000;
const now = Date.parse("2026-12-17T01:49:00Z");
const at = minutesAgo => new Date(now - minutesAgo * minute).toISOString();

test("a merge job waiting for a hosted runner while hosted runners are off is cancelled", () => {
  const result = diagnoseMergeQueue({
    now, hostedRunners: false, lastCompletedAt: at(11),
    runs: [
      { id: 1, status: "queued", created_at: at(2 * 24 * 60), jobs: [{ status: "queued", labels: ["ubuntu-latest"] }] },
      { id: 2, status: "pending", created_at: at(60), jobs: [] },
    ],
  });
  assert.deepEqual(result.cancel.map(run => run.id), [1]);
  assert.equal(result.dispatch, true);
});

test("a hosted job is left alone when hosted runners are enabled", () => {
  const result = diagnoseMergeQueue({
    now, hostedRunners: true, lastCompletedAt: at(1),
    runs: [{ id: 1, status: "queued", created_at: at(30), jobs: [{ status: "queued", labels: ["ubuntu-latest"] }] }],
  });
  assert.deepEqual(result, { cancel: [], dispatch: false });
});

test("pending runs that GitHub never starts after the queue empties are replaced by one fresh run", () => {
  const result = diagnoseMergeQueue({
    now, hostedRunners: false, lastCompletedAt: at(11),
    runs: [
      { id: 3, status: "pending", created_at: at(2 * 24 * 60), jobs: [] },
      { id: 4, status: "pending", created_at: at(30), jobs: [] },
    ],
  });
  assert.deepEqual(result.cancel.map(run => run.id), [3, 4]);
  assert.equal(result.dispatch, true);
});

test("a merge job queued for the self-hosted pool is a healthy wait", () => {
  const result = diagnoseMergeQueue({
    now, hostedRunners: false, lastCompletedAt: at(40),
    runs: [
      { id: 5, status: "queued", created_at: at(40), jobs: [{ status: "queued", labels: ["poem-arm64"] }] },
      { id: 6, status: "pending", created_at: at(35), jobs: [] },
    ],
  });
  assert.deepEqual(result, { cancel: [], dispatch: false });
});

test("a running merge job is healthy", () => {
  const result = diagnoseMergeQueue({
    now, hostedRunners: false, lastCompletedAt: at(40),
    runs: [
      { id: 7, status: "in_progress", created_at: at(1), jobs: [{ status: "in_progress", labels: ["poem-arm64"] }] },
      { id: 8, status: "pending", created_at: at(30), jobs: [] },
    ],
  });
  assert.deepEqual(result, { cancel: [], dispatch: false });
});

test("a queue that only just emptied gets time to start its next run", () => {
  const result = diagnoseMergeQueue({
    now, hostedRunners: false, lastCompletedAt: at(1),
    runs: [{ id: 9, status: "pending", created_at: at(60), jobs: [] }],
  });
  assert.deepEqual(result, { cancel: [], dispatch: false });
});

test("watchMergeQueue cancels the blocking run and dispatches one merge run on the default branch", async () => {
  const calls = [];
  const runsByStatus = {
    queued: [{ id: 1, status: "queued", created_at: at(24 * 60) }],
    pending: [{ id: 2, status: "pending", created_at: at(30) }],
    completed: [{ id: 0, status: "completed", updated_at: at(20) }],
  };
  const github = {
    paginate: async (method, args) => method(args),
    rest: { actions: {
      listWorkflowRuns: async args => {
        assert.equal(args.workflow_id, "merge-labeled-pr.yml");
        return args.status === "completed" ? { data: { workflow_runs: runsByStatus.completed } } : runsByStatus[args.status] ?? [];
      },
      listJobsForWorkflowRun: async ({ run_id }) =>
        run_id === 1 ? [{ status: "queued", labels: ["ubuntu-latest"] }] : [],
      cancelWorkflowRun: async ({ run_id }) => { calls.push(`cancel:${run_id}`); },
      createWorkflowDispatch: async ({ workflow_id, ref }) => { calls.push(`dispatch:${workflow_id}@${ref}`); },
    } },
  };
  const lines = [];
  const context = { repo: { owner: "team", repo: "cairn" }, payload: { repository: { default_branch: "main" } } };
  const core = { info: line => lines.push(line), warning: line => lines.push(line) };
  await watchMergeQueue({ github, context, core, hostedRunners: false, now });
  assert.deepEqual(calls, ["cancel:1", "dispatch:merge-labeled-pr.yml@main"]);
  assert.ok(lines.some(line => line.includes("run 1") && line.includes("ubuntu-latest")), lines.join("\n"));
});

test("watchMergeQueue changes nothing when the queue is healthy", async () => {
  const calls = [];
  const github = {
    paginate: async (method, args) => method(args),
    rest: { actions: {
      listWorkflowRuns: async args => args.status === "completed"
        ? { data: { workflow_runs: [{ updated_at: at(1) }] } }
        : args.status === "in_progress" ? [{ id: 7, status: "in_progress", created_at: at(1) }] : [],
      listJobsForWorkflowRun: async () => [{ status: "in_progress", labels: ["poem-arm64"] }],
      cancelWorkflowRun: async ({ run_id }) => { calls.push(`cancel:${run_id}`); },
      createWorkflowDispatch: async () => { calls.push("dispatch"); },
    } },
  };
  const context = { repo: { owner: "team", repo: "cairn" }, payload: { repository: { default_branch: "main" } } };
  await watchMergeQueue({ github, context, core: { info() {}, warning() {} }, hostedRunners: false, now });
  assert.deepEqual(calls, []);
});
