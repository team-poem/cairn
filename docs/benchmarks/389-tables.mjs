// Print every table in 389-current-models.md and the README from the committed evidence alone.
//
//   node docs/benchmarks/389-tables.mjs
//
// Claude amounts are the provider-reported cost in the evidence. Codex amounts come from
// 389-codex-usd.json, which 389-estimate-usd.mjs derives from recorded tokens. No model calls.
import { readFile } from "node:fs/promises";

const load = async (name) => ({ source: name, ...JSON.parse(await readFile(new URL(`./${name}`, import.meta.url), "utf8")) });
const names = {
  "claude-fable-5-2": "Fable 5.2", "claude-opus-5-5": "Opus 5.5", "claude-sonnet-5-5": "Sonnet 5.5", "claude-haiku-5-5": "Haiku 5.5",
  "gpt-6.2-astra": "GPT-6.2 Astra", "gpt-6.2-sol": "GPT-6.2 Sol", "gpt-6.1-terra": "GPT-6.1 Terra", "gpt-6-luna": "GPT-6 Luna",
};
const journeys = { navigation: "Navigation", form: "Form save", stateful: "Login → cart → order" };
const usd = await load("389-codex-usd.json");
const sum = (rows, read) => rows.reduce((total, row) => total + read(row), 0);
const tokens = (usage) => usage.inputTokens + usage.cacheReadTokens + usage.cacheCreationTokens + usage.outputTokens;
const calls = (count) => `${count} ${count === 1 ? "call" : "calls"}`;
const phaseOf = (record) => (record.action === "discover" ? "discovery" : record.observedUsage.llmCalls > 0 ? "repair" : "replay");

function amount(measurement, records, digits, estimate) {
  if (measurement.configuration.llm.backend === "codex") return estimate ? `~$${Number(estimate.estimatedCostUsd).toFixed(digits)}` : "not estimated";
  return records.every((record) => typeof record.costUsd === "number") ? `$${sum(records, (record) => record.costUsd).toFixed(digits)}` : "unknown";
}
const cell = (measurement, records, digits, estimate) => `${amount(measurement, records, digits, estimate)} · ${calls(sum(records, (record) => record.observedUsage.llmCalls))}`;
const passed = (records) => `${records.filter((record) => record.passed).length}/${records.length}`;
const costRuns = (file) => file.measurements.filter((measurement) => measurement.kind === "cost-comparison");
const base = (label) => label.replace(/-rerun$/, "");
// A repeated schedule sits directly under the run it repeats, and both rows say which one they are.
function ordered(file) {
  const runs = costRuns(file);
  return runs.filter((run) => run.label === base(run.label)).flatMap((run) => [run, ...runs.filter((other) => other.label === `${run.label}-rerun`)]);
}
function runNote(file, label) {
  if (label !== base(label)) return " (second run)";
  return costRuns(file).some((run) => run.label === `${label}-rerun`) ? " (first run)" : "";
}

function costTable(file) {
  const lines = ["| Model | Journey | Discover every run | Discover once + replay | Tokens (every run → once) | Passed | Repairs |", "| --- | --- | ---: | ---: | ---: | ---: | ---: |"];
  for (const measurement of ordered(file)) {
    const model = measurement.configuration.llm.model;
    const estimate = usd.estimates.find((row) => row.source === file.source && row.label === measurement.label);
    for (const tier of measurement.configuration.tiers) {
      const arm = (name) => measurement.records.filter((record) => record.tier === tier && record.arm === name);
      const priced = (name) => estimate?.tiers?.find((row) => row.tier === tier)[name];
      const count = (name) => sum(arm(name), (record) => tokens(record.observedUsage)).toLocaleString("en-US");
      lines.push(`| ${names[model]}${runNote(file, measurement.label)} | ${journeys[tier]} | ${cell(measurement, arm("agent"), 4, priced("agent"))} | ${cell(measurement, arm("cairn"), 4, priced("cairn"))} | ${count("agent")} → ${count("cairn")} | ${passed([...arm("agent"), ...arm("cairn")])} | ${arm("cairn").filter((record) => record.refrozen).length} |`);
    }
  }
  return lines.join("\n");
}

function healTable(file) {
  const lines = ["| Model | Discovery (run 1) | Repair (run 4) | Replays after repair (runs 5–6) | cairn, 6 runs | agent, 6 runs | Passed |", "| --- | ---: | ---: | ---: | ---: | ---: | ---: |"];
  for (const measurement of costRuns(file).filter((row) => row.configuration.arms.length === 2)) {
    const model = measurement.configuration.llm.model;
    const estimate = usd.estimates.find((row) => row.source === file.source && row.label === measurement.label);
    const cairn = measurement.records.filter((record) => record.arm === "cairn");
    const agent = measurement.records.filter((record) => record.arm === "agent");
    const phase = (name) => cairn.filter((record) => phaseOf(record) === name);
    const after = cairn.filter((record) => record.index > 3);
    const repair = phase("repair");
    const refrozen = repair.filter((record) => record.refrozen).length;
    lines.push(`| ${names[model]} | ${cell(measurement, phase("discovery"), 6, estimate?.phases?.discovery)} | ${repair.length ? `${cell(measurement, repair, 6, estimate?.phases?.repair)} · ${refrozen}/${repair.length} re-frozen` : "no repair call"} | ${after.filter((record) => record.passed).length}/${after.length} pass · ${calls(sum(after, (record) => record.observedUsage.llmCalls))} | ${cell(measurement, cairn, 6, estimate?.totals?.cairn)} | ${cell(measurement, agent, 6, estimate?.totals?.agent)} | ${passed(measurement.records)} |`);
  }
  return lines.join("\n");
}

function controlTable(file) {
  const lines = ["| Model | Fixture | Frozen capture | Engine / observed calls | Result | Detail |", "| --- | --- | --- | --- | --- | --- |"];
  for (const measurement of file.measurements.filter((row) => row.kind === "reliability")) {
    for (const record of measurement.records) lines.push(`| ${measurement.label} | ${measurement.configuration.fixtureVersion} | \`${(record.scenarioHash ?? "").slice(0, 12)}\` | ${record.usage?.llmCalls ?? "unknown"} / ${record.observedUsage?.llmCalls ?? "unknown"} | ${record.passed ? "pass" : "fail"} | ${(record.error?.message ?? record.engineVerdict?.detail ?? "").replaceAll("|", "\\|").slice(0, 110)} |`);
  }
  return lines.join("\n");
}

function conditions(files) {
  const lines = ["| Run | Schedule | Model | Source commit | CLI | Started (UTC) | Finished (UTC) | Attempted | Incomplete |", "| --- | --- | --- | --- | --- | --- | --- | ---: | --- |"];
  for (const file of files) for (const measurement of costRuns(file)) lines.push(`| ${measurement.label} | ${measurement.configuration.fixtureVersions.join(" ")} | \`${measurement.configuration.llm.model}\` | \`${measurement.engine.commit.slice(0, 12)}\`${measurement.engine.dirty ? " (dirty)" : ""} | ${measurement.runtime.llmCli} | ${measurement.startedAt} | ${measurement.finishedAt} | ${measurement.attempted}/${measurement.requested} | ${measurement.incomplete ? `yes: ${measurement.stopReason}` : "no"} |`);
  return lines.join("\n");
}

const [claudeCost, claudeHeal, codexCost, codexHeal] = await Promise.all(["claude-cost", "claude-heal", "codex-cost", "codex-heal"].map((name) => load(`389-${name}.json`)));
console.log([
  "## Rename schedule: Claude, provider-reported", costTable(claudeCost),
  "## Rename schedule: Codex, estimated", costTable(codexCost),
  "## Repair schedule: Claude, provider-reported", healTable(claudeHeal),
  "## Repair schedule: Codex, estimated", healTable(codexHeal),
  "## Replay controls with the model forbidden", controlTable(claudeHeal), "", controlTable(codexHeal),
  "## Runs", conditions([claudeCost, claudeHeal, codexCost, codexHeal]),
].join("\n\n"));
