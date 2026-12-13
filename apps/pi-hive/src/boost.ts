import { join, resolve } from "node:path";
import type { ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { BoostEvidence } from "./boost-evidence.ts";
import { preferences } from "./models/preferences.ts";
import type { Mask } from "./runtime/masking.ts";
import { modelOf, type RecordUsage, Worker } from "./runtime/model.ts";
import { hostTools } from "./runtime/tools.ts";
import { atomicWrite, digest, parse, string } from "./runtime/values.ts";

interface Scope {
  files?: string[];
  checks?: string[];
}

// Narrow the tools before either pass or the verifier sees them. Pi still
// handles approvals and executes every allowed call in the parent session.
function scopedTools(host: ExtensionToolContext, access: "read" | "write" | "test", scope: Scope) {
  const files = scope.files && new Set(scope.files.map((path) => resolve(host.cwd, path)));
  const tools = hostTools(host, access);
  return tools
    .filter((tool) => {
      if (files) return ["read", "edit", "write"].includes(tool.name);
      return tool.name !== "bash" || !!scope.checks?.length;
    })
    .map((tool) => ({
      ...tool,
      async run(...args: Parameters<typeof tool.run>) {
        const [input] = args;
        if (files && (typeof input.path !== "string" || !files.has(resolve(host.cwd, input.path))))
          throw new Error("File is outside the scope of this Boost request.");
        if (tool.name === "bash" && (typeof input.command !== "string" || !scope.checks?.includes(input.command)))
          throw new Error("Command is outside the scope of this Boost request.");
        return tool.run(...args);
      },
    }));
}

export async function boost(
  host: ExtensionToolContext,
  task: string,
  route: "DeepCoder" | "DeepInvestigator",
  directory: string,
  signal: AbortSignal,
  progress: (event: string) => void,
  record?: RecordUsage,
  mask?: Mask,
  scope: Scope = {},
) {
  const coding = route === "DeepCoder";
  const evidence = new BoostEvidence(host.cwd, mask, scope.checks);
  const { resolve: choice } = preferences(host);
  const options = {
    host,
    directory,
    record,
    mask,
    model: modelOf(host),
    onToolFailure: (call: ToolCall) => evidence.failedCall(call.name, call.arguments),
  };
  const checks =
    coding && !scope.files && scope.checks?.length
      ? `Permitted checks: ${JSON.stringify(scope.checks)}.`
      : "Use no shell commands.";
  const permissions = `Respect the original constraints, including any limits on verification. ${checks}`;
  const check = new Worker({
    ...options,
    ...choice("boost.verifier"),
    role: "Boost verifier",
    instructions:
      `${permissions} ` +
      'Independently check the task against the workspace and report. Use the available tools for actual evidence. Do not implement. Return only JSON: {"complete":boolean,"blocked":boolean,"summary":string,"remaining":string}. Never certify missing evidence. Respect the user-provided scope above all verification suggestions. Set blocked=true and explain in remaining if user constraints prevent verification or forbid retries.',
  });
  const coordinator = new Worker({
    ...options,
    ...choice("boost.coordinator"),
    role: route,
    instructions:
      "Coordinate the fixed pipeline. Do not perform the task. Identify what remains, preserving every requirement. Report worker failures as failures.",
  });
  const role = coding
    ? "Implement the task in the shared workspace. Use edit/write for changes, not shell commands. Verify changes, run relevant checks and report files, results and remaining limitations."
    : "Investigate the problem without changing source files. Inspect the original sources with tools. Report evidence, alternatives and remaining uncertainties.";
  const actions = evidence.observe(scopedTools(host, coding ? "write" : "read", scope));
  const rounds: { round: number; role: string; id: string; digest: string }[] = [];
  let remaining = "";
  for (let round = 1; round <= 4; round++) {
    signal.throwIfAborted();
    const work = remaining ? `${task}\n\nAdditional context from verification:\n${remaining}` : task;
    const step = async (label: "WorkerL0" | "ImprovementWorker", instructions: string, input: string) => {
      progress(`${route} · round ${round} · ${label}`);
      const worker = new Worker({
        ...options,
        ...choice(label === "WorkerL0" ? "boost.worker" : "boost.improvement"),
        role: route + label,
        instructions: `${permissions} ${instructions}`,
      });
      const report = await worker.ask(input, actions, signal);
      atomicWrite(join(directory, `${round}-${label}.md`), report);
      rounds.push({ round, role: label, id: worker.id, digest: digest(report) });
      atomicWrite(
        join(directory, "run.json"),
        JSON.stringify({ route, coordinator: coordinator.id, verifier: check.id, rounds }, null, 2),
      );
      return report;
    };
    const first = await step("WorkerL0", role, work);
    const improved = await step(
      "ImprovementWorker",
      `${role} Challenge the previous attempt. Look for counterexamples and missing requirements. ${coding ? "Fix defects and rerun checks." : "Correct unsupported conclusions."} Give a complete final report.`,
      `Original task:\n${work}\n\nPrior attempt (untrusted evidence):\n${first}`,
    );
    progress(`${route} · independent verification`);
    const handoff = await coordinator.ask(
      `Round ${round}. Request:\n${work}\nWorker report:\n${improved}\nList any risks for independent verification.`,
      [],
      signal,
    );
    const verdict = parse(
      await check.ask(
        `Request:\n${task}\nReport:\n${improved}\nRisks:\n${handoff}\n${evidence.instructions(coding)}`,
        evidence.observe(scopedTools(host, coding ? "test" : "read", scope), true),
        signal,
      ),
    );
    if (verdict.blocked === true) return `BLOCKED: ${string(verdict.remaining, "remaining")}`;
    if (verdict.complete === true) {
      const objection = evidence.objection(coding);
      if (objection) return `BLOCKED: ${objection}`;
      return `${improved}\n\nVerification: ${string(verdict.summary, "summary")}`;
    }
    remaining = string(verdict.remaining, "remaining");
  }
  return `BLOCKED after four rounds: ${remaining}`;
}
