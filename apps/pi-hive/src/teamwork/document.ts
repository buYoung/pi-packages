import { join, resolve } from "node:path";
import { fileVersion } from "../runtime/read-evidence.ts";
import { atomicWrite, parse, string } from "../runtime/values.ts";
import { incomplete } from "./evidence.ts";
import { settle } from "./stages.ts";
import type { Member, Team } from "./team.ts";

const inspect = { direct: true, readOnly: true };

// Only the source map may carry trailing prose. Verdicts and edit instructions
// still require an entire JSON response. Never choose between competing maps.
function sourceMap(response: string) {
  const text = response.trim();
  const block = /^```(?:json)?[ \t]*\r?\n([\s\S]*?)\r?\n```[ \t]*\r?\n/i.exec(text);
  if (!block) return parse(text);
  const tail = text.slice(block[0].length);
  if (/```|[{}]/.test(tail) || incomplete(tail)) throw new Error("Ambiguous document source map.");
  return parse(block[1]);
}

function segments(map: Record<string, unknown>, ingestor: Member, preflight: Member) {
  if (
    map.missing !== "" ||
    !Array.isArray(map.segments) ||
    !map.segments.length ||
    map.segments.length > 12 ||
    ingestor.evidence.hasBlockingFailure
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
  const map = sourceMap(
    await team.run(
      ingestor,
      `${task}\nRead every supplied file in full with read. Use pages as needed, omitting limit at EOF. Divide all lines into 1 to 12 contiguous nonoverlapping ranges in order. Use "path entirety" for a whole file. If incomplete, explain in missing. Return only the map, not review findings. JSON only: {"segments":["relative/path 1-20","relative/path 21-32"],"missing":""}.`,
      inspect,
    ),
  );
  const ranges = segments(map, ingestor, preflight);
  if (!ranges) return { status: "blocked", report: "Cannot verify complete, consecutive source coverage." };
  team.finish(ingestor);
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
          (r, index) =>
            r.evidence.hasBlockingFailure || incomplete(findings[index]) || !r.evidence.covered(path, first, last),
        )
      )
        throw new Error("Incomplete document inspection.");
      const evidence = `${assignment}\nIndependent reviews:\n${findings.join("\n\n")}`;
      const coverage = await team.run(
        group,
        `${evidence}\nCheck the assigned range against both reviews. Resolve conflicting claims and identify omissions. Return a coverage assessment without delegating.`,
        inspect,
      );
      if (incomplete(coverage) || group.evidence.hasBlockingFailure) throw new Error("Incomplete coverage assessment.");
      const synthesis = team.child(group, "teamwork_synthesizer");
      const review = await team.run(synthesis, `${evidence}\nCoverage assessment:\n${coverage}`, {
        direct: true,
        noTools: true,
        leanPrompt: true,
      });
      if (incomplete(review) || synthesis.evidence.hasBlockingFailure) throw new Error("Incomplete review synthesis.");
      team.finishAll([...readers, group, synthesis]);
      return {
        review,
        completed: {
          range: label,
          first,
          last,
          confirmedReaders: readers.map((reader) => reader.worker.id),
          coverage: group.worker.id,
          synthesis: synthesis.worker.id,
        },
      };
    }),
  );
  const findings = reviews.map(({ review, completed }) => ({ range: completed.range, review }));
  const report = await team.run(
    lead,
    `${task}\nHive completed ingestion, two independent reads per range, coverage checks and synthesis. Write the final review in the user's language. Cite the source for each finding and preserve uncertainty. Return the findings in Markdown without attributing them to workers or narrating the review process.\n${JSON.stringify(findings)}`,
    inspect,
  );
  const file = join(dir, "DOCUMENT_REVIEW_REPORT.md");
  const current = () => ranges.every((range) => fileVersion(range.path) === range.version);
  if (incomplete(report) || lead.evidence.hasBlockingFailure || !current())
    return { status: "blocked", report: "The document changed or the review is incomplete." };
  atomicWrite(file, report);
  team.finish(lead);
  const saved = fileVersion(file);
  return {
    status: "complete",
    report,
    stages: {
      preflight: preflight.worker.id,
      ingestion: ingestor.worker.id,
      ranges: reviews.map(({ completed }) => completed),
      finalReview: lead.worker.id,
      recheckedByLead: ranges
        .filter(({ path, first, last }) => lead.evidence.covered(path, first, last))
        .map((range) => range.label),
    },
    sources: ranges.map((range) => range.label),
    confirmedBy: (reviewer: Member) =>
      !!saved &&
      saved === fileVersion(file) &&
      current() &&
      ranges.every(({ path, first, last }) => reviewer.evidence.covered(path, first, last)),
  };
}
