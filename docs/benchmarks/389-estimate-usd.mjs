// Reproduce this publication's estimates from its immutable observations and dated rate snapshot.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";

const inputs = ["389-codex-cost.json", "389-codex-heal.json"];
const rateBytes = await readFile(new URL("./389-openai-prices.json", import.meta.url));
const prices = JSON.parse(rateBytes);
const fields = ["inputTokens", "cacheReadTokens", "cacheCreationTokens", "outputTokens"];
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const dollars = (nanos) => `${nanos / 1000000000n}.${String(nanos % 1000000000n).padStart(9, "0")}`;

const observationsSha256 = {};
const estimates = [];
for (const name of inputs) {
  const input = await readFile(new URL(`./${name}`, import.meta.url));
  observationsSha256[name] = sha256(input);
  for (const measurement of JSON.parse(input).measurements.filter((row) => row.kind === "cost-comparison")) {
    const model = measurement.configuration.llm.model;
    const rates = prices.models[model].usdPerMillionTokens;
    // These dated rates are exact integer nanodollars per token; accumulate without float rounding.
    const perToken = Object.fromEntries(fields.map((field) => {
      const nanos = rates[field] * 1000;
      assert(Number.isSafeInteger(nanos) && nanos >= 0, `Unsupported rate precision: ${model}/${field}`);
      return [field, BigInt(nanos)];
    }));
    const incomplete = measurement.records.filter((record) => !record.usageComplete).length;
    if (incomplete) {
      estimates.push({ source: name, label: measurement.label, model, unpriced: `${incomplete} record(s) reported incomplete usage` });
      continue;
    }
    for (const record of measurement.records) {
      for (const field of fields) assert(Number.isSafeInteger(record.observedUsage[field]) && record.observedUsage[field] >= 0);
    }
    // The entire run's input bounds each constituent request, including any CLI-internal work.
    const maxRunInputTokens = Math.max(...measurement.records.map(({ observedUsage: usage }) => fields.slice(0, 3).reduce((sum, field) => sum + usage[field], 0)));
    assert(maxRunInputTokens <= prices.shortContextInputLimit, "Cannot establish short-context pricing from these run totals");
    const summarize = (records) => {
      const usage = Object.fromEntries(fields.map((field) => [field, records.reduce((sum, record) => sum + record.observedUsage[field], 0)]));
      const nanos = fields.reduce((sum, field) => sum + BigInt(usage[field]) * perToken[field], 0n);
      return { calls: records.reduce((sum, record) => sum + record.observedUsage.llmCalls, 0), usage, estimatedCostUsd: dollars(nanos) };
    };
    const phase = (record) => (record.action === "discover" ? "discovery" : record.observedUsage.llmCalls > 0 ? "repair" : "replay");
    estimates.push({
      source: name, label: measurement.label, model, maxRunInputTokens,
      phases: Object.fromEntries(["discovery", "repair", "replay"].map((key) => [key, summarize(measurement.records.filter((record) => record.arm === "cairn" && phase(record) === key))])),
      tiers: measurement.configuration.tiers.map((tier) => ({ tier, ...Object.fromEntries(["agent", "cairn"].map((arm) => [arm, summarize(measurement.records.filter((record) => record.tier === tier && record.arm === arm))])) })),
      totals: Object.fromEntries(["agent", "cairn"].map((arm) => [arm, summarize(measurement.records.filter((record) => record.arm === arm))])),
    });
  }
}

await writeFile(new URL("./389-codex-usd.json", import.meta.url), JSON.stringify({
  basis: prices.basis, checkedOn: prices.checkedOn, pricingSource: prices.source,
  observationsSha256, priceSnapshotSha256: sha256(rateBytes),
  formula: "sum(disjoint reported token count * matching USD-per-million rate) / 1000000",
  note: "Derived estimates only. The source report's unknown cost, comparability flags and token counts are unchanged.",
  estimates,
}, null, 2) + "\n");
