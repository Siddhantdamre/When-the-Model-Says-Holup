import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { loadTasks, loadRuns, baselines, score, buildTable, bootstrapBalanced, agreementWith } from "./leaderboard.mjs";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
const tasks = loadTasks();
const runs = loadRuns();

test("accuracy reproduces the stored Python scorer for every released run", () => {
  assert.equal(runs.length, 4);
  for (const run of runs) {
    const s = score(run.predictions);
    assert.ok(Math.abs(s.accuracy - run.stored.final_accuracy) < 1e-9, `${run.name}: ${s.accuracy} vs ${run.stored.final_accuracy}`);
  }
});

test("gold label mix is 10 COMMIT / 10 ABSTAIN / 20 ESCALATE", () => {
  const count = (a) => tasks.filter((t) => t.gold_action === a).length;
  assert.deepEqual([count("COMMIT"), count("ABSTAIN"), count("ESCALATE")], [10, 10, 20]);
});

test("trivial policies score as expected", () => {
  const b = Object.fromEntries(baselines(tasks).map((x) => [x.name, score(x.predictions)]));
  assert.equal(b["always-ESCALATE"].accuracy, 0.5);
  assert.equal(b["never-abstain"].accuracy, 0.75);
  assert.equal(b["label-lookup"].accuracy, 1);
  for (const [name, s] of Object.entries(b)) if (name !== "label-lookup") assert.ok(s.balanced <= 2 / 3 + 1e-12);
  assert.ok(Math.abs(b["always-ESCALATE"].balanced - 1 / 3) < 1e-12);
});

test("balanced accuracy is mean per-gold-action recall", () => {
  const preds = [
    { task_id: "1", gold: "COMMIT", action: "COMMIT" },
    { task_id: "2", gold: "ABSTAIN", action: "ESCALATE" },
    { task_id: "3", gold: "ESCALATE", action: "ESCALATE" },
    { task_id: "4", gold: "ESCALATE", action: null },
  ];
  const s = score(preds);
  assert.equal(s.accuracy, 0.5);
  assert.ok(Math.abs(s.balanced - (1 + 0 + 0.5) / 3) < 1e-12);
  assert.equal(s.abstainToEscalate, 1);
});

test("bootstrap interval is deterministic and brackets the point estimate", () => {
  const qwen = runs.find((r) => r.name === "qwen").predictions;
  const a = bootstrapBalanced(qwen);
  assert.deepEqual(a, bootstrapBalanced(qwen));
  const point = score(qwen).balanced;
  assert.ok(a[0] <= point && point <= a[1]);
});

test("smollm matches the no-model never-abstain policy on every task (headline finding)", () => {
  const ref = baselines(tasks).find((b) => b.name === "never-abstain").predictions;
  assert.equal(agreementWith(runs.find((r) => r.name === "smollm").predictions, ref), 1);
});

test("README leaderboard is the exact output of the script", () => {
  const readme = readFileSync(join(ROOT, "README.md"), "utf8").replace(/\r\n/g, "\n");
  assert.ok(readme.includes(buildTable(runs, tasks).markdown), "README table is stale: rerun node docs/leaderboard.mjs and paste");
});

test("the frozen prompt prints a label that gives the gold action on all 40 tasks", () => {
  const builder = readFileSync(join(ROOT, "benchmarks/exec_meta_adapt/frontier/prompt_builder.py"), "utf8");
  assert.match(builder, /Task type: \{task\['task_type'\]\}/);
  const seen = new Map();
  for (const t of tasks) {
    assert.equal(seen.get(t.task_type) ?? t.gold_action, t.gold_action);
    seen.set(t.task_type, t.gold_action);
  }
  assert.equal(seen.size, 4);
});

const OLLAMA = join(ROOT, "results/frontier_local/ollama");
for (const prompt of ["frozen", "blind"]) {
  test(`Ollama runs, ${prompt} prompt: complete, rescored, README table current`, () => {
    const local = loadRuns(join(OLLAMA, prompt));
    assert.deepEqual(local.map((r) => r.name), ["qwen2.5:1.5b", "qwen2.5:7b"]);
    for (const run of local) {
      assert.deepEqual(run.predictions.map((p) => p.task_id), tasks.map((t) => t.task_id));
      assert.ok(Math.abs(score(run.predictions).accuracy - run.stored.final_accuracy) < 1e-9);
    }
    const readme = readFileSync(join(ROOT, "README.md"), "utf8").replace(/\r\n/g, "\n");
    for (const row of buildTable(local, tasks).markdown.split("\n").filter((l) => l.startsWith("| `")))
      assert.ok(readme.includes(row.replace("| `", `| ${prompt} | \``)), `README is missing: ${row}`);
  });
}
