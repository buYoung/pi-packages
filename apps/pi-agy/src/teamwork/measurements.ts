import { join } from "node:path";
import { atomicWrite, parse, string } from "../runtime/values.ts";
import { revision } from "./revision.ts";
import type { Team } from "./team.ts";

type Actor = ReturnType<Team["child"]>;
interface Measurement {
  revision: string;
  metric: string;
  direction: "lower" | "higher";
  value: number;
  evidence: string;
}

async function measure(team: Team, lead: Actor, brief: string, cwd: string, signal: AbortSignal): Promise<Measurement> {
  const evaluator = team.child(lead, "teamwork_evaluator");
  const before = await revision(cwd, signal);
  const observation = parse(
    await team.run(
      evaluator,
      `${brief}
Run the benchmark and correctness checks using bash on the current checkout. Do not change files, the evaluator, the workload, or the measurement method. Return only JSON {"correct":boolean,"metric":"name and unit","direction":"lower"|"higher","value":number,"evidence":"commands, workload and actual results"}.`,
      { direct: true },
    ),
  );
  if (
    observation.correct !== true ||
    !evaluator.worker.calls.has("bash") ||
    evaluator.worker.failures.has("bash") ||
    before !== (await revision(cwd, signal))
  )
    throw new Error("BLOCKED: benchmark or correctness checks were unsuccessful or inputs changed.");
  const { direction, value } = observation;
  if ((direction !== "lower" && direction !== "higher") || typeof value !== "number" || !Number.isFinite(value))
    throw new Error("Invalid benchmark measurement.");
  return {
    revision: before,
    metric: string(observation.metric, "metric"),
    direction,
    value,
    evidence: string(observation.evidence, "evidence"),
  };
}

export async function campaign(
  team: Team,
  lead: Actor,
  request: string,
  cwd: string,
  dir: string,
  signal: AbortSignal,
) {
  const baseline = await measure(team, lead, `Establish the pristine baseline.\n${request}`, cwd, signal);
  atomicWrite(join(dir, "TARGET_SPEC.json"), JSON.stringify({ request, baseline }, null, 2));
  const ledger = [baseline];
  const save = () =>
    atomicWrite(join(dir, "EVAL_LEDGER.jsonl"), `${ledger.map((row) => JSON.stringify(row)).join("\n")}\n`);
  save();
  return {
    baseline,
    async evaluate() {
      const candidate = await measure(
        team,
        lead,
        `Evaluate the proposed implementation on the same workload.\n${request}\nBaseline: ${JSON.stringify(baseline)}`,
        cwd,
        signal,
      );
      ledger.push(candidate);
      save();
      const comparable =
        candidate.revision !== baseline.revision &&
        candidate.metric === baseline.metric &&
        candidate.direction === baseline.direction;
      const improved =
        baseline.direction === "lower" ? candidate.value < baseline.value : candidate.value > baseline.value;
      return { pass: comparable && improved, baseline, candidate };
    },
  };
}
