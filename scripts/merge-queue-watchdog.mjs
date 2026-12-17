// The merge workflow queues every run behind one concurrency group, so a single run that can
// never start holds back every merge request behind it. GitHub keeps such a run for 24 hours.
const MERGE_WORKFLOW = "merge-labeled-pr.yml";
const ACTIVE_STATUSES = ["in_progress", "queued", "waiting", "requested", "pending"];
const HOSTED_LABEL = /^(ubuntu|macos|windows)-/;
const STALL_MS = 10 * 60_000;

const hostedJob = job => job.status !== "completed" && job.status !== "in_progress"
  && job.labels.some(label => HOSTED_LABEL.test(label));

export function diagnoseMergeQueue({ runs, lastCompletedAt, now, hostedRunners, stallMs = STALL_MS }) {
  const cancel = [];
  const rest = [];
  for (const run of runs) {
    const job = !hostedRunners && run.jobs.find(hostedJob);
    if (job) cancel.push({ id: run.id, reason: `waits for ${job.labels.join(",")}, which no runner serves` });
    else rest.push(run);
  }
  // A run with a job is running or waiting for a runner. Pending runs with nothing ahead of them
  // should start within seconds; GitHub has been seen leaving them for good. Runs that waited
  // behind a cancelled one were not stalled, so they are judged on a later pass.
  const started = rest.some(run => run.jobs.length > 0);
  if (!cancel.length && !started && rest.length) {
    const oldest = Math.min(...rest.map(run => Date.parse(run.created_at)));
    const idleSince = Math.max(oldest, lastCompletedAt ? Date.parse(lastCompletedAt) : 0);
    if (now - idleSince > stallMs) {
      for (const run of rest) cancel.push({ id: run.id, reason: "pending while nothing ahead of it runs" });
    }
  }
  return { cancel, dispatch: cancel.length > 0 };
}

export async function watchMergeQueue({ github, context, core, hostedRunners, now = Date.now() }) {
  const { owner, repo } = context.repo;
  const listed = [];
  for (const status of ACTIVE_STATUSES) {
    listed.push(...await github.paginate(github.rest.actions.listWorkflowRuns,
      { owner, repo, workflow_id: MERGE_WORKFLOW, status, per_page: 100 }));
  }
  const runs = [];
  for (const run of new Map(listed.map(run => [run.id, run])).values()) {
    const jobs = await github.paginate(github.rest.actions.listJobsForWorkflowRun,
      { owner, repo, run_id: run.id, per_page: 100 });
    runs.push({ ...run, jobs });
  }
  const { data } = await github.rest.actions.listWorkflowRuns(
    { owner, repo, workflow_id: MERGE_WORKFLOW, status: "completed", per_page: 1 });
  const lastCompletedAt = data.workflow_runs[0]?.updated_at;

  const { cancel, dispatch } = diagnoseMergeQueue({ runs, lastCompletedAt, now, hostedRunners });
  if (!cancel.length) {
    core.info(`Merge queue healthy: ${runs.length} active run(s).`);
    return;
  }
  for (const run of cancel) {
    core.warning(`Cancelling merge run ${run.id}: ${run.reason}.`);
    await github.rest.actions.cancelWorkflowRun({ owner, repo, run_id: run.id });
  }
  if (dispatch) {
    // Each merge run evaluates every open needs-merge pull request, so one fresh run replaces them all.
    const ref = context.payload.repository?.default_branch
      ?? (await github.rest.repos.get({ owner, repo })).data.default_branch;
    await github.rest.actions.createWorkflowDispatch({ owner, repo, workflow_id: MERGE_WORKFLOW, ref });
    core.info(`Started a fresh merge run on ${ref}.`);
  }
}
