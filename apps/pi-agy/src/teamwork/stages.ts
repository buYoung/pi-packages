import { join } from "node:path";
import { atomicWrite, bounded, parse, string } from "../runtime/values.ts";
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

export async function documentReview(team: Team, lead: Actor, task: string, dir: string) {
  const ingestor = team.child(lead, "teamwork_ingestor");
  const map = parse(
    await team.run(
      ingestor,
      `${task}\nRead the source. Divide all of it into 1 to 12 contiguous, nonoverlapping ranges. Return JSON {"segments":["document path and exact range"],"missing":"any unavailable material or empty string"}.`,
      inspect,
    ),
  );
  if (
    map.missing ||
    !Array.isArray(map.segments) ||
    map.segments.length < 1 ||
    map.segments.length > 12 ||
    !ingestor.worker.calls.size
  )
    return { status: "blocked", report: `Cannot establish complete coverage: ${JSON.stringify(map)}` };
  const ranges = map.segments.map((s) => string(s, "segment"));
  const groups = ranges.map(() => team.child(lead, "teamwork_group"));
  const reviews = await settle(
    groups.map(async (group, i) => {
      const assignment = `${task}\nReview only this range: ${ranges[i]}. Cite each finding and flag missing coverage.`;
      const readers = [team.child(group, "teamwork_worker"), team.child(group, "teamwork_worker")];
      const findings = await settle(
        readers.map((reader, index) =>
          team.run(
            reader,
            `${assignment}\nFocus on ${index ? "omissions and counterexamples" : "accuracy and internal consistency"}. Read the source yourself.`,
            inspect,
          ),
        ),
      );
      if (readers.some((r) => !r.worker.calls.size)) throw new Error("Incomplete document inspection.");
      const evidence = `${assignment}\nIndependent reviews:\n${findings.join("\n\n")}`;
      const coverage = await team.run(
        group,
        `${evidence}\nCheck the assigned range against both reviews. Resolve conflicting claims and identify omissions. Return a coverage assessment without delegating.`,
        inspect,
      );
      const synthesis = team.child(group, "teamwork_synthesizer");
      return team.run(synthesis, `${evidence}\nCoverage assessment:\n${coverage}`, inspect);
    }),
  );
  const report = await team.run(
    lead,
    `${task}\nWrite the complete review in the user's language. Account for every range, cite locations and preserve uncertainty. Return Markdown, not an artifact path.\n${JSON.stringify(ranges.map((range, i) => ({ range, review: reviews[i] })))}`,
    inspect,
  );
  atomicWrite(join(dir, "DOCUMENT_REVIEW_REPORT.md"), report);
  return { status: "complete", report };
}

export async function mathematics(team: Team, lead: Actor, task: string, dir: string, round: number) {
  const conductor = team.child(lead, "teamwork_conductor");
  const stage = async (name: string, brief: string, critic = false) => {
    const supervisor = team.child(conductor, critic ? "teamwork_critic_orchestrator" : "teamwork_orchestrator");
    const lane = team.child(supervisor, "teamwork_follower");
    const result = await team.run(lane, `Task: ${task}\nStage: ${name}. ${brief}`, inspect);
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
    `${task}\nSynthesize a corrected complete proof, disclosing all unresolved gaps. Return the actual proof.\n${improved}\n${criticism}\n${references}`,
    inspect,
  );
  const check = parse(await stage("verify", `Verify independently. ${verdict}\n${report}`, true));
  if (check.pass !== true)
    return { status: "retry", report: `${bounded(report, 10000)}\nObjection: ${string(check.evidence, "evidence")}` };
  return { status: "complete", report };
}

export async function light(team: Team, lead: Actor, task: string) {
  const implementer = team.child(lead, "teamwork_implementer");
  const report = await team.run(implementer, task, { direct: true });
  const review = parse(
    await team.run(
      team.child(lead, "teamwork_reviewer"),
      `${task}\nInspect the result independently. ${verdict}\n${report}`,
      { direct: true },
    ),
  );
  if (review.pass !== true) return { status: "retry", report: string(review.evidence, "evidence") };
  return { status: "complete", report };
}
