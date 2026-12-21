import { join } from "node:path";
import { atomicWrite, parse, string } from "../runtime/values.ts";
import { checkCommand, incomplete } from "./evidence.ts";
import { fingerprint, revision, snapshot } from "./revision.ts";
import type { Team } from "./team.ts";

type Actor = ReturnType<Team["child"]>;
interface Measurement {
  revision: string;
  metric: string;
  direction: "lower" | "higher";
  value: number;
  evidence: string;
  commands: string[];
}

async function measure(team: Team, lead: Actor, brief: string, cwd: string, signal: AbortSignal) {
  const evaluator = team.child(lead, "teamwork_evaluator");
  const before = await snapshot(cwd, signal);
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
    !evaluator.evidence.commands.some(checkCommand) ||
    evaluator.evidence.hasBlockingFailure ||
    fingerprint(before) !== (await revision(cwd, signal))
  )
    throw new Error("BLOCKED: benchmark or correctness checks were unsuccessful or inputs changed.");
  const { direction, value } = observation;
  if ((direction !== "lower" && direction !== "higher") || typeof value !== "number" || !Number.isFinite(value))
    throw new Error("Invalid benchmark measurement.");
  const measurement: Measurement = {
    revision: fingerprint(before),
    commands: evaluator.evidence.commands,
    metric: string(observation.metric, "metric"),
    direction,
    value,
    evidence: string(observation.evidence, "evidence"),
  };
  if (incomplete(measurement.evidence)) throw new Error("BLOCKED: benchmark evidence is incomplete.");
  return { files: before, measurement };
}

export async function campaign(
  team: Team,
  lead: Actor,
  request: string,
  cwd: string,
  dir: string,
  signal: AbortSignal,
) {
  const { measurement: baseline, files: original } = await measure(
    team,
    lead,
    `Establish the pristine baseline.\n${request}`,
    cwd,
    signal,
  );
  atomicWrite(join(dir, "TARGET_SPEC.json"), JSON.stringify({ request, baseline }, null, 2));
  const ledger = [baseline];
  const save = () =>
    atomicWrite(join(dir, "EVAL_LEDGER.jsonl"), `${ledger.map((row) => JSON.stringify(row)).join("\n")}\n`);
  save();
  return {
    baseline,
    async evaluate(artifact: string) {
      const { measurement: candidate, files } = await measure(
        team,
        lead,
        `Evaluate the proposed implementation on the same workload.\n${request}\nBaseline: ${JSON.stringify(baseline)}`,
        cwd,
        signal,
      );
      ledger.push(candidate);
      save();
      // The submitted implementation must be the change. Comparing scores
      // across different workloads, evaluators or check commands is meaningless.
      const changed = [...new Set([...original.keys(), ...files.keys()])].filter(
        (path) => original.get(path) !== files.get(path),
      );
      const comparable =
        changed.length === 1 &&
        changed[0] === artifact &&
        JSON.stringify(candidate.commands) === JSON.stringify(baseline.commands) &&
        candidate.revision !== baseline.revision &&
        candidate.metric === baseline.metric &&
        candidate.direction === baseline.direction;
      const improved =
        baseline.direction === "lower" ? candidate.value < baseline.value : candidate.value > baseline.value;
      return { pass: comparable && improved, baseline, candidate };
    },
  };
}
