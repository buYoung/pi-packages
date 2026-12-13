import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { boost } from "./boost.ts";
import { learn } from "./learn.ts";
import { maskedError, sessionMask } from "./runtime/masking.ts";
import { modelOf, recent } from "./runtime/model.ts";
import { bounded, choices, schema, stateRoot, strings, text } from "./runtime/values.ts";
import { MissingBoard } from "./swarm/board.ts";
import { newSwarm, restore, resumeAddressed, Swarm } from "./swarm/runtime.ts";
import { coordinatorPrompt, definitions } from "./swarm/tools.ts";
import { showBoard } from "./swarm/view.ts";
import { parameters, teamwork } from "./teamwork/workflow.ts";

interface Request {
  id: string;
  root: string;
  mode: "boost" | "teamwork";
  task: string;
  history: string;
}

const runName = "agy_run";
const output = (value: unknown) => ({
  content: [{ type: "text" as const, text: typeof value === "string" ? bounded(value) : JSON.stringify(value) }],
  details: {},
});
const boardNames = definitions.map((d) => d.name);

export default function register(pi: ExtensionAPI) {
  let request: Request | undefined;
  let swarm: Swarm | undefined;
  let lifetime = new AbortController();
  let active = false;
  let teamTurn = false;
  let learning = false;
  const endingBatch = new Set<string>();
  const added = new Set<string>();
  const message = (content: string) => pi.sendMessage({ customType: "agy", content, display: true });
  const activate = (names: string[]) => {
    const before = pi.getActiveTools();
    const extra = names.filter((name) => !before.includes(name));
    if (!extra.length) return extra;
    try {
      pi.setActiveTools([...before, ...extra]);
      const current = pi.getActiveTools();
      if (names.some((name) => !current.includes(name)))
        throw new Error("Pi's tool selection excludes a required tool.");
    } catch (error) {
      pi.setActiveTools(before);
      throw error;
    }
    for (const name of extra) added.add(name);
    return extra;
  };
  const deactivate = (names: string[]) => {
    const remove = names.filter((name) => added.delete(name));
    if (remove.length) pi.setActiveTools(pi.getActiveTools().filter((t) => !remove.includes(t)));
  };
  const shutdown = async () => {
    lifetime.abort();
    teamTurn = false;
    request = undefined;
    const previous = swarm;
    swarm = undefined;
    try {
      await previous?.close();
    } catch (error) {
      if (!(error instanceof MissingBoard)) throw error;
    }
  };
  const setup = async (ctx: ExtensionContext) => {
    await shutdown();
    deactivate([runName, ...boardNames]);
    lifetime = new AbortController();
    learning = active = false;
    const pointer = restore(ctx);
    if (!pointer || !ctx.isProjectTrusted()) return;
    let session: Swarm | undefined;
    try {
      session = new Swarm(pi, pointer, sessionMask(pi, ctx));
      if (session.board.snapshot().completed) return;
      activate(boardNames);
      swarm = session;
    } catch (error) {
      if (!(error instanceof MissingBoard)) throw error;
      pi.appendEntry("agy-swarm", null);
      message(error.message);
    } finally {
      if (session && session !== swarm) await session.close();
    }
  };
  pi.on("session_start", (_event, ctx) => setup(ctx));
  pi.on("session_tree", (_event, ctx) => setup(ctx));
  pi.on("session_shutdown", shutdown);
  pi.on("agent_start", () => swarm?.started());
  pi.on("tool_call", (event) => {
    if (teamTurn && !event.parentToolCallId && event.toolName !== runName)
      return { block: true, reason: "Use agy_run for the current Teamwork request." };
  });
  // Pi stops only when every successful result in a batch asks it to stop.
  pi.on("message_end", ({ message }) => {
    if (!swarm || message.role !== "assistant") return;
    endingBatch.clear();
    const calls = message.content.filter((p) => p.type === "toolCall");
    if (
      calls.some((c) => c.name === "swarm_wait") &&
      calls.every((c) => c.name === "post_message" || c.name === "swarm_wait")
    ) {
      for (const call of calls) endingBatch.add(call.id);
    }
  });
  pi.on("agent_settled", async (event) => {
    endingBatch.clear();
    teamTurn = false;
    if (request) {
      if (!event.aborted && request.mode === "teamwork") message("No team was dispatched.");
      request = undefined;
    }
    deactivate([runName]);
    if (!swarm) return;
    swarm.settled(event.aborted);
    if (swarm.board.snapshot().completed) {
      const finished = swarm;
      swarm = undefined;
      deactivate(boardNames);
      await finished.close();
    }
  });

  const command = (
    name: string,
    description: string,
    handler: (args: string, ctx: ExtensionCommandContext) => Promise<void>,
  ) => {
    pi.registerCommand(name, {
      description,
      handler: async (args, ctx) => {
        const epoch = lifetime;
        try {
          await handler(args.trim(), ctx);
        } catch (error) {
          if (!epoch.signal.aborted) message(maskedError(sessionMask(pi, ctx), error));
        }
      },
    });
  };
  function available(ctx: ExtensionContext) {
    if (!ctx.isIdle() || request || active || learning) throw new Error("Wait for the current task to finish.");
    modelOf(ctx);
  }
  for (const mode of ["boost", "teamwork"] as const) {
    command(
      mode,
      mode === "boost"
        ? "Solve directly or run a coding or investigation pipeline"
        : "Interview, dispatch specialists and verify delivery",
      async (input, ctx) => {
        available(ctx);
        if (swarm) throw new Error("Finish the active swarm first.");
        let task = input;
        const missing = mode === "teamwork" ? !parameters(task).task.trim() : !task;
        if (missing && ctx.hasUI) {
          const { signal } = lifetime;
          const answer = await ctx.ui.input("Task", undefined, { signal });
          if (signal.aborted || !answer) return;
          task = [task, answer].filter(Boolean).join(" ");
        } else if (missing) throw new Error("A task is required.");
        available(ctx);
        if (!ctx.isProjectTrusted()) throw new Error("Worker sessions require a trusted project.");
        const id = randomUUID();
        const mask = sessionMask(pi, ctx);
        const pending = {
          id,
          mode,
          root: stateRoot(ctx),
          task: mask.text(task),
          history: mask.text(recent(ctx, true)),
        };
        activate([runName]);
        teamTurn = mode === "teamwork";
        request = pending;
        pi.sendMessage(
          {
            customType: "agy-request",
            content: `/${mode} ${request.task}\n${mode === "teamwork" ? "Call agy_run with route Teamwork. Do not solve the task yourself." : "Tell the user your chosen route. Choose Solo for simple work or tasks outside coding and investigation, and solve those directly. Otherwise call agy_run with route DeepCoder for implementation or DeepInvestigator for research, before any preliminary work."} Request ID: ${id}. If the task relies on prior user messages, supply only the relevant verbatim excerpts as context. Do not delegate by any other mechanism.`,
            display: true,
          },
          { triggerTurn: true },
        );
      },
    );
  }
  pi.registerTool({
    name: runName,
    label: "Agy",
    description:
      "Execute the current explicit /boost or /teamwork request and return verified evidence. No other request can be substituted. For Boost, if the user limits access to specific files, supply their exact project-relative paths in files. For unrestricted DeepCoder tasks only, list any permitted, necessary verification commands in checks. Omit checks when the user prohibits shell use. Workers cannot run other commands.",
    parameters: schema(
      {
        id: text,
        route: choices("DeepCoder", "DeepInvestigator", "Teamwork"),
        context: text,
        files: strings,
        checks: strings,
      },
      ["id", "route"],
    ) as unknown as ToolDefinition["parameters"],
    defaultActive: false,
    reachesTools: () => ["read", "bash", "edit", "write", "grep", "find", "ls", "web_search", "fetch_content"],
    exposure: "model-only",
    executionMode: "sequential",
    async execute(_id, params, abort, onUpdate, ctx) {
      const input = params as Record<string, unknown>;
      const pending = request;
      if (!pending || input.id !== pending.id || pending.root !== stateRoot(ctx))
        throw new Error("No matching explicit request.");
      if (!ctx.isProjectTrusted()) throw new Error("Worker sessions require a trusted project.");
      const route = input.route;
      if (pending.mode === "teamwork" ? route !== "Teamwork" : route !== "DeepCoder" && route !== "DeepInvestigator")
        throw new Error("Wrong route for this request.");
      const mask = sessionMask(pi, ctx);
      const context = typeof input.context === "string" ? mask.text(input.context.trim()) : "";
      if (context && !pending.history.includes(context))
        throw new Error("Use a verbatim excerpt from a previous user message.");
      const task = pending.task + (context ? `\nEarlier user context:\n${context}` : "");
      request = undefined;
      active = true;
      const epoch = lifetime;
      const signal = abort ? AbortSignal.any([abort, epoch.signal]) : epoch.signal;
      const progress = (event: string) => {
        if (!signal.aborted) onUpdate?.(output(event));
      };
      const dir = join(pending.root, pending.mode, pending.id);
      try {
        const report =
          route === "Teamwork"
            ? await teamwork(ctx, task, dir, signal, progress, (entry) => pi.appendUsage(entry), mask)
            : await boost(
                ctx,
                task,
                route as "DeepCoder" | "DeepInvestigator",
                dir,
                signal,
                progress,
                (entry) => pi.appendUsage(entry),
                mask,
                { files: input.files as string[] | undefined, checks: input.checks as string[] | undefined },
              );
        if (pending.mode === "boost" && report.startsWith("BLOCKED")) throw new Error(report);
        return output(report);
      } finally {
        if (epoch === lifetime) active = false;
      }
    },
  });
  command("learn", "Review a proposed rule or skill from this conversation", async (focus, ctx) => {
    available(ctx);
    const epoch = lifetime;
    learning = true;
    try {
      const result = await learn(
        ctx,
        focus,
        join(stateRoot(ctx), "learn", randomUUID()),
        epoch.signal,
        (entry) => pi.appendUsage(entry),
        sessionMask(pi, ctx),
      );
      if (!epoch.signal.aborted) message(result);
    } finally {
      if (epoch === lifetime) learning = false;
    }
  });

  async function board(ctx: ExtensionContext, channel?: string) {
    const id = swarm?.pointer.id ?? restore(ctx)?.id;
    if (!id || !ctx.isProjectTrusted()) throw new Error("No active swarm.");
    const report = await showBoard(ctx, id, sessionMask(pi, ctx), swarm, channel);
    if (report) message(report);
  }
  pi.registerShortcut("alt+w", {
    description: "Swarm board",
    handler: async (ctx) => {
      if (ctx.isProjectTrusted() && (swarm || restore(ctx))) await board(ctx);
    },
  });
  command("swarm", "Coordinate parallel workers or open the live board", async (args, ctx) => {
    const view = /^board(?:\s+--channel\s+(\S+))?$/.exec(args);
    if (view) return board(ctx, view[1]);
    if (args === "stop") {
      if (swarm) {
        const old = swarm;
        swarm = undefined;
        deactivate(boardNames);
        pi.appendEntry("agy-swarm", null);
        await old.close();
      }
      return;
    }
    available(ctx);
    if (!ctx.isProjectTrusted()) throw new Error("Swarm requires a trusted project.");
    const mask = sessionMask(pi, ctx);
    args = mask.text(args);
    const joinId = /^join\s+(\S+)$/.exec(args)?.[1];
    if (/^board\s+--/.test(args) || args === "join")
      throw new Error("Expected board [--channel <name>] or join <board-id>.");
    if (joinId && swarm) throw new Error("Already in a swarm.");
    if (!args) return board(ctx);
    // Do not create, join or reopen a board until Pi accepts the necessary tools.
    const addressed = !joinId && args.startsWith("@") && (!swarm || swarm.pointer.actor === "coordinator");
    const extra = activate(
      joinId || addressed || (swarm && swarm.board.snapshot().members.length > 1) ? boardNames : ["swarm"],
    );
    try {
      const resumed = addressed ? resumeAddressed(ctx, args) : undefined;
      if (!swarm) {
        const pointer = resumed ?? newSwarm(ctx, args, joinId);
        swarm = new Swarm(pi, pointer, mask);
        if (!resumed) pi.appendEntry("agy-swarm", pointer);
      }
      const task = resumed
        ? `Resume the existing swarm. Use post_message to address the requested workers, then wait for their replies. Do not create replacements.\n${args}`
        : swarm.pointer.actor === "coordinator"
          ? `${coordinatorPrompt}\nTask: ${args}`
          : `You are @${swarm.pointer.actor}. Check read_board for your assignment. Report results to @coordinator and park using swarm_wait.`;
      pi.sendMessage({ customType: "agy-swarm-request", content: task, display: true }, { triggerTurn: true });
    } catch (error) {
      deactivate(extra);
      throw error;
    }
  });

  for (const def of definitions) {
    pi.registerTool({
      ...def,
      label: def.name,
      defaultActive: false,
      reachesTools: () => ["read", "bash", "edit", "write", "grep", "find", "ls", "web_search", "fetch_content"],
      exposure: "model-only",
      executionMode: "sequential",
      parameters: def.parameters as unknown as ToolDefinition["parameters"],
      async execute(_id, params, signal, _update, ctx) {
        const session = swarm;
        if (!session) throw new Error("Use /swarm first.");
        const input = params as Record<string, unknown>;
        const safe = sessionMask(pi, ctx).json(input);
        const extra = def.name === "swarm" && safe.action === "add" ? activate(boardNames) : [];
        try {
          const result = await session.execute(session.pointer.actor, def.name, safe, ctx, signal ?? lifetime.signal);
          if (session !== swarm) throw new Error("Session changed.");
          return { ...output(result), terminate: endingBatch.has(_id) || def.name === "swarm_wait" };
        } catch (error) {
          if (session === swarm) deactivate(extra);
          throw error;
        }
      },
    });
  }
}
