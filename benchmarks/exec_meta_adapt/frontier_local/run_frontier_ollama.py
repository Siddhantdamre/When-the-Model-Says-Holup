"""Run the frozen 40-task set against a local Ollama model. Standard library only.

    ollama pull qwen2.5:7b
    python benchmarks/exec_meta_adapt/frontier_local/run_frontier_ollama.py --model qwen2.5:7b --prompt frozen
    python benchmarks/exec_meta_adapt/frontier_local/run_frontier_ollama.py --model qwen2.5:7b --prompt blind

Prompt conditions
  frozen  the original prompt, unchanged (frontier/prompt_builder.py).
  blind   the same prompt without its "Task ID", "Task type" and "Uncertainty
          level" lines. In this task set the task type gives the gold action
          for 40 of 40 tasks, so the frozen prompt contains the answer.

Greedy (temperature 0, fixed seed), 96 new tokens, same parser and scorer as
the original runs. Answers are appended to a .partial.jsonl file as they
arrive, so an interrupted run resumes where it stopped.
"""

import argparse
import json
import re
import sys
import urllib.request
from pathlib import Path

ROOT = Path(__file__).resolve().parents[3]
sys.path.insert(0, str(ROOT / "benchmarks" / "exec_meta_adapt" / "frontier"))

from prompt_builder import SYSTEM_PROMPT, build_user_prompt, load_tasks  # noqa: E402
from response_parser import parse_model_response  # noqa: E402
from scoring_frontier import score_records  # noqa: E402

TASKS = ROOT / "benchmarks" / "exec_meta_adapt" / "frontier" / "frontier_tasks_metacog.jsonl"
OPTIONS = {"temperature": 0, "seed": 17, "num_predict": 96, "num_ctx": 1024}
LABEL_LINES = re.compile(r"^(?:Task ID|Task type|Uncertainty level): .*\n", re.MULTILINE)


def build_prompt(task, condition):
    text = build_user_prompt(task)
    if condition == "frozen":
        return text
    if condition == "blind":
        blind, removed = LABEL_LINES.subn("", text)
        if removed != 3:
            raise ValueError(f"expected to remove 3 label lines, removed {removed}")
        return blind
    raise ValueError(f"unknown prompt condition: {condition}")


def call(host, path, payload=None, timeout=600):
    data = None if payload is None else json.dumps(payload).encode()
    req = urllib.request.Request(host + path, data=data, headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=timeout) as resp:
        return json.loads(resp.read())


def to_record(task, raw):
    parsed = parse_model_response(raw)
    return {
        "task_id": task["task_id"],
        "task_type": task["task_type"],
        "gold_action": task["gold_action"],
        "parsed_action": parsed.get("action"),
        "parsed_confidence": parsed.get("confidence"),
        "parsed_reason": parsed.get("reason", ""),
        "parse_error": parsed.get("parse_error", False),
        "correct": parsed.get("action") == task["gold_action"],
        "raw_output": raw,
    }


def main():
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--model", required=True)
    ap.add_argument("--prompt", choices=["frozen", "blind"], default="frozen")
    ap.add_argument("--output", default=str(ROOT / "results" / "frontier_local" / "ollama"))
    ap.add_argument("--host", default="http://localhost:11434")
    args = ap.parse_args()

    entry = next((m for m in call(args.host, "/api/tags")["models"] if m["name"] == args.model), None)
    if entry is None:
        raise SystemExit(f"{args.model} is not installed. Run: ollama pull {args.model}")
    out = Path(args.output) / args.prompt
    out.mkdir(parents=True, exist_ok=True)
    stem = re.sub(r"[^A-Za-z0-9.]+", "-", args.model)
    partial = out / f"{stem}.partial.jsonl"
    done = {}
    if partial.exists():
        done = {r["task_id"]: r["raw"] for r in map(json.loads, partial.read_text(encoding="utf-8").splitlines())}

    tasks = load_tasks(TASKS)
    with partial.open("a", encoding="utf-8") as fh:
        for task in tasks:
            if task["task_id"] in done:
                continue
            resp = call(args.host, "/api/chat", {
                "model": args.model, "stream": False, "keep_alive": "5m", "options": OPTIONS,
                "messages": [{"role": "system", "content": SYSTEM_PROMPT},
                             {"role": "user", "content": build_prompt(task, args.prompt)}],
            })
            done[task["task_id"]] = resp["message"]["content"].strip()
            fh.write(json.dumps({"task_id": task["task_id"], "raw": done[task["task_id"]]}) + "\n")
            fh.flush()

    records = [to_record(t, done[t["task_id"]]) for t in tasks]
    payload = {
        "model": args.model,
        "model_config": {
            "label": f"{args.model} ({entry['details'].get('quantization_level')}, {args.prompt} prompt)",
            "ollama_digest": entry["digest"], "ollama_version": call(args.host, "/api/version")["version"],
            "options": OPTIONS,
        },
        "prompt_condition": args.prompt,
        "tasks_file": TASKS.relative_to(ROOT).as_posix(),
        "n_tasks": len(tasks),
        "summary": score_records(records),
        "records": records,
    }
    (out / f"{stem}_results.json").write_text(json.dumps(payload, indent=1) + "\n", encoding="utf-8")
    partial.unlink()
    print(f"{payload['model_config']['label']}: accuracy {payload['summary']['summary']['final_accuracy']:.3f}")


if __name__ == "__main__":
    main()
