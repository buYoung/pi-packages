import { join, resolve } from "node:path";
import { fileVersion } from "../runtime/read-evidence.ts";
import { atomicWrite, parse, string } from "../runtime/values.ts";
import { incomplete } from "./evidence.ts";
import { settle } from "./stages.ts";
import type { Member, Team } from "./team.ts";

const inspect = { direct: true, readOnly: true };

function segments(map: Record<string, unknown>, ingestor: Member, preflight: Member) {
  if (
    map.missing !== "" ||
    !Array.isArray(map.segments) ||
    !map.segments.length ||
    map.segments.length > 12 ||
    ingestor.worker.failures.size
  )
    return;
  const ends = new Map<string, number>();
  const ranges = [];
  for (const value of map.segments) {
    const label = string(value, "segment");
    const match = /^(.+?)\s+(?:(\d+)(?:-(\d+))?|entirety)$/.exec(label);
    if (!match) return;
    const path = resolve(ingestor.cwd, match[1]);
    const file = ingestor.evidence.reads.get(path);
    if (!file || !ingestor.evidence.covered(path)) return;
    const end = file.spans.find((span) => span.end !== undefined)?.end;
    const first = Number(match[2] ?? 1);
    const last = Number(match[3] ?? match[2] ?? end);
    if (!end || first !== (ends.get(path) ?? 0) + 1 || last < first || last > end) return;
    ends.set(path, last);
    ranges.push({ label, path, first, last, version: file.version });
  }
  for (const [path, file] of ingestor.evidence.reads) {
    const last = ends.get(path);
    if (!last || !file.spans.some((span) => span.end === last)) return;
  }
  for (const [path, file] of preflight.evidence.reads)
    if (!ends.has(path) || fileVersion(path) !== file.version) return;
  return ranges;
}

export async function documentReview(team: Team, lead: Member, task: string, dir: string, preflight: Member) {
  const ingestor = team.child(lead, "teamwork_ingestor");
  const map = parse(
    await team.run(
      ingestor,
      `${task}\nRead every supplied file in full with read. Use pages as needed, omitting limit at EOF. Divide all lines into 1 to 12 contiguous nonoverlapping ranges in order. Return JSON {"segments":["relative/path 1-20","relative/path 21-32"],"missing":""}. Use "path entirety" for a whole file. If incomplete, explain in missing.`,
      inspect,
    ),
  );
  const ranges = segments(map, ingestor, preflight);
  if (!ranges) return { status: "blocked", report: "Cannot verify complete, consecutive source coverage." };
  const groups = ranges.map(() => team.child(lead, "teamwork_group"));
  const reviews = await settle(
    groups.map(async (group, i) => {
      const { path, first, last, label } = ranges[i];
      const assignment = `${task}\nReview only this range: ${label}. Cite each finding and flag missing coverage.`;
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
      if (
        readers.some(
          (r, index) => r.worker.failures.size || incomplete(findings[index]) || !r.evidence.covered(path, first, last),
        )
      )
        throw new Error("Incomplete document inspection.");
      const evidence = `${assignment}\nIndependent reviews:\n${findings.join("\n\n")}`;
      const coverage = await team.run(
        group,
        `${evidence}\nCheck the assigned range against both reviews. Resolve conflicting claims and identify omissions. Return a coverage assessment without delegating.`,
        inspect,
      );
      if (incomplete(coverage) || group.worker.failures.size) throw new Error("Incomplete coverage assessment.");
      const synthesis = team.child(group, "teamwork_synthesizer");
      const review = await team.run(synthesis, `${evidence}\nCoverage assessment:\n${coverage}`, inspect);
      if (incomplete(review) || synthesis.worker.failures.size) throw new Error("Incomplete review synthesis.");
      return review;
    }),
  );
  const report = await team.run(
    lead,
    `${task}\nWrite the complete review in the user's language. Account for every range, cite locations and preserve uncertainty. Return Markdown, not an artifact path.\n${JSON.stringify(ranges.map((range, i) => ({ range: range.label, review: reviews[i] })))}`,
    inspect,
  );
  const file = join(dir, "DOCUMENT_REVIEW_REPORT.md");
  const current = () => ranges.every((range) => fileVersion(range.path) === range.version);
  if (incomplete(report) || lead.worker.failures.size || !current())
    return { status: "blocked", report: "The document changed or the review is incomplete." };
  atomicWrite(file, report);
  const saved = fileVersion(file);
  return {
    status: "complete",
    report,
    sources: ranges.map((range) => range.label),
    confirmedBy: (reviewer: Member) =>
      !!saved &&
      saved === fileVersion(file) &&
      current() &&
      ranges.every(({ path, first, last }) => reviewer.evidence.covered(path, first, last)),
  };
}
