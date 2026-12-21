import { join } from "node:path";
import { atomicWrite, bounded, parse, string } from "../runtime/values.ts";
import { incomplete } from "./evidence.ts";
import type { Team } from "./team.ts";

type Actor = ReturnType<Team["child"]>;
const inspect = { direct: true, readOnly: true };
const verdict = 'Return only JSON {"pass":boolean,"evidence":"specific observations or missing evidence"}.';

// Drain all parallel work even if a lane fails. A late lane must not overlap the next repair.
export async function settle<T>(operations: Promise<T>[]) {
  const results = await Promise.allSettled(operations);
  return results.map((r) => {
    if (r.status === "rejected") throw r.reason;
    return r.value;
  });
}

export async function mathematics(team: Team, lead: Actor, task: string, dir: string, round: number) {
  const conductor = team.child(lead, "teamwork_conductor");
  const stage = async (name: string, brief: string, critic = false) => {
    const supervisor = team.child(conductor, critic ? "teamwork_critic_orchestrator" : "teamwork_orchestrator");
    const lane = team.child(supervisor, "teamwork_follower");
    const result = await team.run(lane, `Task: ${task}\nStage: ${name}. ${brief}`, inspect);
    team.finish(lane);
    atomicWrite(join(dir, `math-${round}-${name}.md`), result);
    return result;
  };
  const draft = await stage("generate", "Develop a complete proof, with explicit assumptions and dependencies.");
  const referee = await stage("referee", `Check each inference for gaps.\n${draft}`, true);
  const improved = await stage("improve", `Revise this proof to address the referee.\n${draft}\n${referee}`);
  const [criticism, references] = await settle([
    stage("critic", `Seek counterexamples and missing cases.\n${improved}`, true),
    stage("references", `Check external results and whether their hypotheses apply.\n${improved}`, true),
  ]);
  const report = await team.run(
    conductor,
    `${task}\nSynthesize a corrected complete proof, disclosing all unresolved gaps. Return the proof itself, without attributing verdicts to other workers.\n${improved}\n${criticism}\n${references}`,
    inspect,
  );
  if (incomplete(report) || conductor.evidence.hasBlockingFailure) return { status: "blocked", report };
  team.finish(conductor);
  const check = parse(await stage("verify", `Verify independently. ${verdict}\n${report}`, true));
  const evidence = string(check.evidence, "evidence");
  if (check.pass !== true || incomplete(evidence))
    return { status: "retry", report: `${bounded(report, 10000)}\nObjection: ${evidence}` };
  return { status: "complete", report };
}

export async function light(team: Team, lead: Actor, task: string) {
  const implementer = team.child(lead, "teamwork_implementer");
  const report = await team.run(implementer, task, { direct: true });
  if (
    incomplete(report) ||
    implementer.evidence.hasBlockingFailure ||
    !implementer.evidence.writes.size ||
    !implementer.evidence.current()
  )
    return { status: "blocked", report: "The implementation has no confirmed changes." };
  const reviewer = team.child(lead, "teamwork_reviewer");
  const review = parse(
    await team.run(reviewer, `${task}\nInspect the result independently. ${verdict}\n${report}`, { direct: true }),
  );
  const evidence = string(review.evidence, "evidence");
  if (
    review.pass !== true ||
    incomplete(evidence) ||
    reviewer.evidence.hasBlockingFailure ||
    !reviewer.evidence.examined([...implementer.evidence.writes.keys()]) ||
    !implementer.evidence.current()
  )
    return { status: "retry", report: evidence };
  team.finishAll([implementer, reviewer]);
  return { status: "complete", report };
}
