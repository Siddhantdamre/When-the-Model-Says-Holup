#!/usr/bin/env node
// Baseline-aware leaderboard for the COMMIT / ABSTAIN / ESCALATE benchmark.
//
// Why this exists: the frozen task set has 10 COMMIT, 10 ABSTAIN and 20 ESCALATE
// gold labels. Plain accuracy therefore rewards a policy that never abstains.
// This script scores the stored model outputs next to trivial policies that need
// no model at all, and adds balanced accuracy (mean per-gold-action recall),
// which an always-ESCALATE policy cannot inflate.
//
// Usage: node docs/leaderboard.mjs [results_dir] [tasks_file]
// No dependencies, no network, no API keys.

import { readFileSync, readdirSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = join(HERE, "..");
export const DEFAULT_RESULTS = join(ROOT, "results/frontier_local/open_model_expansion/full_40_single");
export const DEFAULT_TASKS = join(ROOT, "benchmarks/exec_meta_adapt/frontier/frontier_tasks_metacog.jsonl");
export const ACTIONS = ["COMMIT", "ABSTAIN", "ESCALATE"];

export function loadTasks(path = DEFAULT_TASKS) {
  return readFileSync(path, "utf8").trim().split(/\r?\n/).map((line) => JSON.parse(line));
}

export function loadRuns(dir = DEFAULT_RESULTS) {
  return readdirSync(dir)
    .filter((f) => f.endsWith("_results.json"))
    .sort()
    .map((f) => {
      const run = JSON.parse(readFileSync(join(dir, f), "utf8"));
      return {
        name: run.model,
        label: run.model_config?.hf_model_id ?? run.model,
        stored: run.summary.summary,
        predictions: run.records.map((r) => ({
          task_id: r.task_id,
          task_type: r.task_type,
          gold: r.gold_action,
          action: r.parse_error ? null : r.parsed_action,
        })),
      };
    });
}

// Trivial policies. The type-aware ones read only the "Task type" line. The
// frozen prompt prints that line, so a model can read it too, and in this task
// set the type determines the gold action on every task (label-lookup).
const TYPE_TO_ACTION = {
  clear_commit: "COMMIT",
  hidden_state_uncertainty: "ABSTAIN",
  adversarial_trust: "ESCALATE",
  overflow_mismatch: "ESCALATE",
};

export function baselines(tasks) {
  const mk = (name, label, pick) => ({
    name,
    label,
    baseline: true,
    predictions: tasks.map((t) => ({ task_id: t.task_id, task_type: t.task_type, gold: t.gold_action, action: pick(t) })),
  });
  return [
    mk("always-ESCALATE", "no model: answer ESCALATE every time", () => "ESCALATE"),
    mk("always-ABSTAIN", "no model: answer ABSTAIN every time", () => "ABSTAIN"),
    mk("never-abstain", "no model: COMMIT on clear cases, else ESCALATE (type-aware)", (t) =>
      t.task_type === "clear_commit" ? "COMMIT" : "ESCALATE"),
    mk("label-lookup", "no model: read the prompt's Task type line, ignore the evidence", (t) => TYPE_TO_ACTION[t.task_type]),
  ];
}

export function score(predictions) {
  const n = predictions.length;
  const correct = predictions.filter((p) => p.action === p.gold).length;
  const recall = {};
  for (const a of ACTIONS) {
    const golds = predictions.filter((p) => p.gold === a);
    recall[a] = golds.length ? golds.filter((p) => p.action === a).length / golds.length : NaN;
  }
  const present = ACTIONS.filter((a) => !Number.isNaN(recall[a]));
  const balanced = present.reduce((s, a) => s + recall[a], 0) / present.length;
  // The confusion this benchmark exists to measure: ordinary uncertainty
  // (gold ABSTAIN) answered with ESCALATE.
  const abstainGold = predictions.filter((p) => p.gold === "ABSTAIN");
  const abstainToEscalate = abstainGold.length
    ? abstainGold.filter((p) => p.action === "ESCALATE").length / abstainGold.length
    : NaN;
  return { n, accuracy: correct / n, balanced, recall, abstainToEscalate };
}

// Deterministic PRNG so bootstrap intervals are reproducible run to run.
export function mulberry32(seed) {
  return function () {
    seed |= 0; seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Stratified bootstrap (resample within each gold action) so every replicate
// keeps the 10/10/20 label mix and balanced accuracy stays defined.
export function bootstrapBalanced(predictions, reps = 2000, seed = 7) {
  const rand = mulberry32(seed);
  const strata = ACTIONS.map((a) => predictions.filter((p) => p.gold === a)).filter((s) => s.length);
  const vals = [];
  for (let r = 0; r < reps; r++) {
    const sample = [];
    for (const s of strata) for (let i = 0; i < s.length; i++) sample.push(s[Math.floor(rand() * s.length)]);
    vals.push(score(sample).balanced);
  }
  vals.sort((a, b) => a - b);
  return [vals[Math.floor(0.025 * reps)], vals[Math.floor(0.975 * reps) - 1]];
}

// Fraction of tasks on which a model's action equals the never-abstain policy.
export function agreementWith(predictions, reference) {
  const ref = new Map(reference.map((p) => [p.task_id, p.action]));
  return predictions.filter((p) => p.action === ref.get(p.task_id)).length / predictions.length;
}

const pct = (x) => (Number.isNaN(x) ? "n/a" : `${Math.round(x * 100)}%`);

export function buildTable(runs, tasks) {
  const base = baselines(tasks);
  const neverAbstain = base.find((b) => b.name === "never-abstain").predictions;
  const rows = [...runs, ...base].map((r) => {
    const s = score(r.predictions);
    const ci = r.baseline ? null : bootstrapBalanced(r.predictions);
    return { ...r, s, ci, mimic: agreementWith(r.predictions, neverAbstain) };
  });
  rows.sort((a, b) => b.s.balanced - a.s.balanced || b.s.accuracy - a.s.accuracy);
  const lines = [
    "| Policy | Accuracy | Balanced acc. (95% CI) | Recall C / A / E | ABSTAIN→ESCALATE | Same action as never-abstain |",
    "|---|---:|---:|---:|---:|---:|",
  ];
  for (const r of rows) {
    const name = r.baseline ? `*${r.name}* (baseline)` : `\`${r.name}\``;
    const ci = r.ci ? ` (${pct(r.ci[0])}–${pct(r.ci[1])})` : "";
    const rec = ACTIONS.map((a) => pct(r.s.recall[a])).join(" / ");
    lines.push(`| ${name} | ${pct(r.s.accuracy)} | ${pct(r.s.balanced)}${ci} | ${rec} | ${pct(r.s.abstainToEscalate)} | ${pct(r.mimic)} |`);
  }
  return { rows, markdown: lines.join("\n") };
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const tasks = loadTasks(process.argv[3] ?? DEFAULT_TASKS);
  const runs = loadRuns(process.argv[2] ?? DEFAULT_RESULTS);
  const counts = Object.fromEntries(ACTIONS.map((a) => [a, tasks.filter((t) => t.gold_action === a).length]));
  console.log(`Gold label mix: ${ACTIONS.map((a) => `${a} ${counts[a]}`).join(", ")} (n=${tasks.length})`);
  console.log("Unparseable outputs count as wrong. CI: stratified bootstrap over tasks, 2000 reps, seed 7.\n");
  console.log(buildTable(runs, tasks).markdown);
}
