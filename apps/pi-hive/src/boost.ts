import { join, resolve } from "node:path";
import type { ToolCall } from "@earendil-works/pi-ai";
import type { ExtensionToolContext } from "@earendil-works/pi-coding-agent";
import { BoostEvidence } from "./boost-evidence.ts";
import { preferences } from "./models/preferences.ts";
import type { Mask } from "./runtime/masking.ts";
import type { ToolRegistry } from "./runtime/mcp.ts";
import { type ModelLevels, modelOf, type RecordUsage, Worker, type WorkerEvents } from "./runtime/model.ts";
import { forbidsShell, hostTools } from "./runtime/tools.ts";
import { atomicWrite, digest, parse, string } from "./runtime/values.ts";

interface Scope {
  files?: string[];
  checks?: string[];
  registry?: ToolRegistry;
  // A Git worktree of the session's repository. Defaults to the session directory.
  cwd?: string;
  // The user's message when the main model started Boost from it, quoted for its constraints.
  mention?: string;
}

// Narrow the tools before either pass or the verifier sees them. Pi still
// handles approvals and executes every allowed call in the parent session.
function scopedTools(host: ExtensionToolContext, access: "read" | "write" | "test", scope: Scope) {
  const cwd = scope.cwd ?? host.cwd;
  const files = scope.files && new Set(scope.files.map((path) => resolve(cwd, path)));
  const tools = hostTools(host, access, cwd, undefined, files ? undefined : scope.registry);
  return tools
    .filter((tool) => {
      if (files) return ["read", "edit", "write"].includes(tool.name);
      return tool.name !== "bash" || !!scope.checks?.length;
    })
    .map((tool) => ({
      ...tool,
      async run(...args: Parameters<typeof tool.run>) {
        const [input] = args;
        if (files && (typeof input.path !== "string" || !files.has(resolve(cwd, input.path))))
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
  modelLevels?: ModelLevels,
  events?: WorkerEvents,
) {
  const coding = route === "DeepCoder";
  if (scope.checks && (forbidsShell(task) || (scope.mention !== undefined && forbidsShell(scope.mention))))
    scope = { ...scope, checks: undefined };
  const evidence = new BoostEvidence(scope.cwd ?? host.cwd, mask, scope.checks);
  const { resolve: choice } = preferences(host);
  const options = {
    host,
    events,
    cwd: scope.cwd,
    directory,
    record,
    mask,
    model: modelOf(host),
    modelLevels,
    onToolFailure: (call: ToolCall) => evidence.failedCall(call.name, call.arguments),
  };
  const checks =
    coding && !scope.files && scope.checks?.length
      ? `Permitted checks: ${JSON.stringify(scope.checks)}.`
      : "Use no shell commands.";
  const dispatch =
    scope.mention === undefined
      ? `The parent already invoked boost_run for ${route}. Hive validated the request ID. Only the parent handles routing and relays the final verification.`
      : `The parent started this ${route} Boost run because the user's latest message asked for Boost. The request is the whole task. The parent handled the rest of the user's message, which is quoted only for its constraints: ${JSON.stringify(scope.mention)}. Only the parent handles routing and relays the final verification.`;
  const permissions = `${dispatch} Respect the original constraints, including any limits on verification. ${checks}`;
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
    instructions: `${dispatch} Identify remaining risks for the verifier. Do not perform the task. Report worker failures as failures.`,
  });
  const role = coding
    ? "Implement the task in the shared workspace. Use edit/write for changes, not shell commands. Verify changes, run relevant checks and report files, results and remaining limitations."
    : "Investigate the problem without changing source files. Inspect the original sources with tools. Report evidence, alternatives and remaining uncertainties.";
  const actions = scopedTools(host, coding ? "write" : "read", scope);
  const rounds: { round: number; role: string; id: string; digest: string; tools: string[]; writes: string[] }[] = [];
  const activity = () =>
    JSON.stringify(rounds.map(({ round, role, tools, writes }) => ({ round, role, tools, writes })));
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
      const writes = new Set<string>();
      const report = await worker.ask(input, evidence.observe(actions, false, writes), signal);
      atomicWrite(join(directory, `${round}-${label}.md`), report);
      rounds.push({
        round,
        role: label,
        id: worker.id,
        digest: digest(report),
        tools: [...worker.calls],
        writes: [...writes],
      });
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
      `Original task:\n${work}\nHive recorded these earlier passes: ${activity()}. Distinguish their work from your own.\nPrior attempt (untrusted evidence):\n${first}`,
    );
    progress(`${route} · independent verification`);
    const observed = `Hive recorded successful tools and files written by each worker: ${activity()}. WorkerL0 and ImprovementWorker are separate workers. The report below is from ImprovementWorker.`;
    const handoff = await coordinator.ask(
      `Round ${round}. Request:\n${work}\n${observed}\nWorker report:\n${improved}\nList any risks for independent verification.`,
      [],
      signal,
    );
    const verdict = parse(
      await check.ask(
        `Request:\n${task}\n${observed}\nReport:\n${improved}\nRisks:\n${handoff}\n${evidence.instructions(coding)}`,
        evidence.observe(scopedTools(host, coding ? "test" : "read", scope), true),
        signal,
      ),
    );
    if (verdict.blocked === true) return `BLOCKED: ${string(verdict.remaining, "remaining")}`;
    if (verdict.complete === true) {
      const objection = evidence.objection(coding);
      if (objection) return `BLOCKED: ${objection}`;
      const attribution = coding
        ? rounds
            .filter((step) => step.writes.length)
            .map((step) => `\nRound ${step.round} · ${step.role} changed ${JSON.stringify(step.writes)}`)
            .join("")
        : "";
      return `${improved}${attribution}\n\nVerification: ${string(verdict.summary, "summary")}`;
    }
    remaining = string(verdict.remaining, "remaining");
  }
  return `BLOCKED after four rounds: ${remaining}`;
}
