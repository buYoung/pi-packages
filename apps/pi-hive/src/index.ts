import { randomUUID } from "node:crypto";
import { join } from "node:path";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
  ExtensionToolContext,
  ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { boost } from "./boost.ts";
import { createLearnTool, learnMessage, learnRequest, learnTool, renderLearnRequest } from "./learn.ts";
import { showModels } from "./models/picker.ts";
import { rememberWorkerContext } from "./runtime/context.ts";
import { restrictCoordinator } from "./runtime/coordinator.ts";
import { asksUser, blocksDelegation, delegates, launchesAgent } from "./runtime/delegation.ts";
import { imageTask } from "./runtime/images.ts";
import { builtin, type Mask, maskedError, sessionMask } from "./runtime/masking.ts";
import { modelOf, recent, usageFor } from "./runtime/model.ts";
import { forbidsShell } from "./runtime/tools.ts";
import { bounded, choices, schema, stateRoot, string, strings, text } from "./runtime/values.ts";
import { linkedWorktree, worktreeParameter } from "./runtime/workspace.ts";
import { MissingBoard } from "./swarm/board.ts";
import { newSwarm, restore, resumeAddressed, Swarm } from "./swarm/runtime.ts";
import { coordinatorPrompt, definitions, swarmRun } from "./swarm/tools.ts";
import { showBoard } from "./swarm/view.ts";
import { createSwarmWidget } from "./swarm/widget.ts";
import { parameters, teamwork } from "./teamwork/workflow.ts";
import { createViewerController } from "./viewer/overlay.ts";
import { LiveRunRegistry } from "./viewer/registry.ts";
import { createLiveRunWidget, createRunToolRenderers } from "./viewer/widget.ts";

interface Request {
  id: string;
  root: string;
  mode: "boost" | "teamwork";
  task: string;
  history: string;
}
type Route = "DeepCoder" | "DeepInvestigator" | "Teamwork";

const runNames = { boost: "boost_run", teamwork: "teamwork_run" } as const;
const startNames = { boost: "boost_start", swarm: "swarm_start" } as const;
const output = (value: unknown, details: Record<string, unknown> = {}) => ({
  content: [{ type: "text" as const, text: typeof value === "string" ? bounded(value) : JSON.stringify(value) }],
  details,
});
const boardNames = definitions.map((d) => d.name);

export default function register(pi: ExtensionAPI) {
  let request: Request | undefined;
  let swarm: Swarm | undefined;
  let uiCtx: ExtensionContext | undefined;
  let lastSurface: "run" | "swarm" | undefined;
  let boardOpen = false;
  const runs = new LiveRunRegistry();
  const viewer = createViewerController(runs);
  const currentMask = () => (uiCtx ? sessionMask(pi, uiCtx) : builtin);
  const openViewer = (runId: string, workerId?: string) => {
    if (!uiCtx?.isProjectTrusted()) return;
    viewer.open(uiCtx, { runId, workerId }, sessionMask(pi, uiCtx), pi.getSettings?.().modelThinkingLevels);
  };
  const openSwarmBoard = (ctx: ExtensionContext, memberName?: string) => {
    const activeCtx = uiCtx ?? ctx;
    if (boardOpen || !swarm || !activeCtx.isProjectTrusted()) return;
    const epoch = lifetime;
    void board(activeCtx, undefined, memberName).catch((error) => {
      if (!epoch.signal.aborted) message(maskedError(sessionMask(pi, activeCtx), error));
    });
  };
  const mountSwarmWidget = (ctx: ExtensionContext) => {
    uiCtx = ctx;
    if (!ctx.hasUI || ctx.mode !== "tui" || typeof ctx.ui?.setWidget !== "function") return;
    ctx.ui.setWidget(
      "hive-swarm",
      (tui, theme) =>
        createSwarmWidget({
          getSwarm: () => swarm,
          getMask: currentMask,
          onOpen: (memberName) => openSwarmBoard(ctx, memberName),
          tui,
          theme,
        }),
      { placement: "aboveEditor" },
    );
  };
  const clearSwarmWidget = (ctx?: ExtensionContext) => {
    if (ctx?.ui?.setWidget) ctx.ui.setWidget("hive-swarm", undefined);
    else uiCtx?.ui?.setWidget?.("hive-swarm", undefined);
  };
  // A swarm_start task waits for its turn to settle (sent: false), then for its coordinator run (sent: true).
  let swarmStart: { task: string; token: string; sent: boolean; forbidShell?: boolean } | undefined;
  // The user message that already started Boost or Swarm.
  let consumed: string | undefined;
  // Only a run started by a user message may start Boost or Swarm.
  let userRun = false;
  let lifetime = new AbortController();
  let active = false;
  let teamTurn = false;
  let hiveTurn = false;
  restrictCoordinator(pi, () => hiveTurn);
  // The /learn turn only proposes. Later messages can revise or approve the proposal.
  let learning = false;
  let learnDir: string | undefined;
  const endingBatch = new Set<string>();
  const added = new Set<string>();
  const message = (content: string) => pi.sendMessage({ customType: "hive", content, display: true });
  const activate = (names: string[], fallback?: string[]): string[] => {
    const before = pi.getActiveTools();
    const extra = names.filter((name) => !before.includes(name));
    if (!extra.length) return extra;
    try {
      pi.setActiveTools([...before, ...extra]);
      const current = pi.getActiveTools();
      if (names.some((name) => !current.includes(name))) {
        if (fallback?.every((name) => current.includes(name))) {
          pi.setActiveTools(before);
          return activate(fallback);
        }
        throw new Error("Pi's tool selection excludes a required tool.");
      }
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
    viewer.close();
    uiCtx?.ui?.setWidget?.("hive-workers", undefined);
    clearSwarmWidget();
    runs.clear();
    uiCtx = undefined;
    lastSurface = undefined;
    teamTurn = hiveTurn = false;
    request = undefined;
    swarmStart = undefined;
    consumed = undefined;
    userRun = false;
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
    uiCtx = ctx;
    const starts: string[] = Object.values(startNames);
    deactivate([...Object.values(runNames), ...boardNames, ...starts, learnTool]);
    lifetime = new AbortController();
    learning = active = false;
    learnDir = undefined;
    if (ctx.mode === "tui") {
      for (const name of starts) {
        try {
          activate([name]);
        } catch {
          // Pi's tool selection can exclude either tool.
        }
      }
    } else {
      // A restored interactive transcript or --tools can still list them.
      for (const name of starts) added.delete(name);
      const current = pi.getActiveTools();
      if (current.some((name) => starts.includes(name)))
        pi.setActiveTools(current.filter((name) => !starts.includes(name)));
    }
    const sessionId = ctx.sessionManager.getSessionId();
    // A parked Pi turn can still have a worker reply on its way. A queued swarm
    // start begins its run right after this one settles.
    const untrack = pi.events.on("background-work:query-pending", (query) => {
      if (
        (swarm || swarmStart) &&
        query &&
        typeof query === "object" &&
        "sessionId" in query &&
        query.sessionId === sessionId &&
        "pending" in query &&
        query.pending === false
      )
        query.pending = !!swarmStart || !!swarm?.hasPendingWork();
    });
    lifetime.signal.addEventListener("abort", untrack, { once: true });
    if (!ctx.isProjectTrusted()) return;
    const mask = sessionMask(pi, ctx);
    runs.hydrateBranch(ctx, mask);
    for (const entry of ctx.sessionManager.getBranch()) {
      if (entry.type !== "custom") continue;
      if (entry.customType === "hive-run") lastSurface = "run";
      else if (entry.customType === "hive-swarm" && entry.data) lastSurface = "swarm";
    }
    const pointer = restore(ctx);
    if (!pointer) return;
    let session: Swarm | undefined;
    try {
      session = new Swarm(pi, pointer, mask);
      if (session.board.snapshot().completed) return;
      activate(boardNames);
      swarm = session;
      lastSurface = "swarm";
      mountSwarmWidget(ctx);
    } catch (error) {
      if (!(error instanceof MissingBoard)) throw error;
      pi.appendEntry("hive-swarm", null);
      message(error.message);
    } finally {
      if (session && session !== swarm) await session.close();
    }
  };
  pi.on("session_start", (_event, ctx) => setup(ctx));
  pi.on("session_tree", (_event, ctx) => setup(ctx));
  pi.on("session_shutdown", shutdown);
  pi.on("agent_start", () => swarm?.started());
  // Tools activated here join the run's first request, so the coordinator sees the board tools.
  pi.on("before_agent_start", async (event, ctx) => {
    rememberWorkerContext(ctx, event.systemPromptOptions);
    userRun = event.messageType === "user";
    hiveTurn =
      event.messageType === "custom" &&
      ["hive-boost-request", "hive-teamwork-request", "hive-swarm-request", "hive-board"].includes(
        event.message.customType,
      );
    const start = swarmStart;
    if (start && (swarm || (start.sent && userRun))) swarmStart = undefined;
    // Another extension's run can start first. Keep the start for our own request.
    const token =
      event.messageType === "custom" && event.message.customType === "hive-swarm-request"
        ? (event.message.details as { start?: unknown } | undefined)?.start
        : undefined;
    if (token === undefined) return;
    if (!swarm && start?.sent && token === start.token) {
      swarmStart = undefined;
      let extra: string[] = [];
      try {
        if (!ctx.isProjectTrusted()) throw new Error("Swarm requires a trusted project.");
        extra = activate(boardNames, [swarmRun]);
        const pointer = newSwarm(ctx, start.task);
        swarm = new Swarm(pi, pointer, sessionMask(pi, ctx));
        if (start.forbidShell) swarm.forbidShell();
        lastSurface = "swarm";
        mountSwarmWidget(ctx);
        pi.appendEntry("hive-swarm", pointer);
        return;
      } catch (error) {
        const failed = swarm;
        swarm = undefined;
        clearSwarmWidget(ctx);
        deactivate(extra);
        message(maskedError(sessionMask(pi, ctx), error));
        await failed?.close();
      }
    }
    // A run cannot be cancelled here, so keep the model from acting on the coordinator prompt.
    return {
      message: {
        customType: "hive",
        content: "The swarm did not start. Tell the user and do not call swarm tools.",
        display: false,
      },
    };
  });
  pi.on("tool_call", (event) => {
    if (blocksDelegation(event))
      return { block: true, reason: "This nested tool call is not allowed for this worker." };
    if (hiveTurn) {
      const tool = pi.getAllTools().find((t) => t.name === event.toolName);
      if (
        asksUser(event.toolName, tool, event.input) ||
        delegates(event.toolName, tool, event.input) ||
        (["bash", "powershell", "background_exec"].includes(event.toolName) &&
          "command" in event.input &&
          typeof event.input.command === "string" &&
          launchesAgent(event.input.command))
      )
        return { block: true, reason: "Hive cannot request user input or delegate to external agents." };
    }
    if (learning && (event.toolName === "edit" || event.toolName === "write"))
      return { block: true, reason: `Save the change with ${learnTool}. Apply it after the user approves.` };
    if (teamTurn && !event.parentToolCallId && event.toolName !== runNames.teamwork)
      return { block: true, reason: `Use ${runNames.teamwork} for the current Teamwork request.` };
  });
  // Pi stops only when every successful result in a batch asks it to stop.
  pi.on("message_end", ({ message }) => {
    if (message.role === "user") learning = false;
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
  pi.on("agent_settled", async (event, ctx) => {
    endingBatch.clear();
    teamTurn = hiveTurn = learning = false;
    if (request) {
      if (!event.aborted && request.mode === "teamwork") message("No team was dispatched.");
      request = undefined;
    }
    deactivate(Object.values(runNames));
    // A sent start waits for its own run, which can follow another extension's run.
    const start = swarmStart;
    if (start && !start.sent) {
      if (event.aborted || swarm) swarmStart = undefined;
      else {
        start.sent = true;
        try {
          pi.sendMessage(
            {
              customType: "hive-swarm-request",
              content: `${coordinatorPrompt}\nTask: ${start.task}`,
              display: true,
              details: { start: start.token },
            },
            { triggerTurn: true },
          );
        } catch (error) {
          swarmStart = undefined;
          message(maskedError(sessionMask(pi, ctx), error));
        }
      }
    }
    if (!swarm) return;
    swarm.settled(event.aborted);
    if (swarm.board.snapshot().completed) {
      const finished = swarm;
      swarm = undefined;
      clearSwarmWidget(ctx);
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
    // A sent start that is still pending once Pi is idle lost its run, for example when an earlier
    // queued action failed. Pi reports no event for that. If its run arrives late, it gets the notice.
    if (swarmStart?.sent && ctx.isIdle()) swarmStart = undefined;
    if (!ctx.isIdle() || request || active || learning || swarmStart)
      throw new Error("Wait for the current task to finish.");
    modelOf(ctx);
  }
  // A model-initiated start needs the user's latest message to ask for it, once.
  function latestRequest(ctx: ExtensionContext, label: string, pattern: RegExp) {
    if (!ctx.isProjectTrusted()) throw new Error("Worker sessions require a trusted project.");
    if (ctx.mode !== "tui") throw new Error(`${label} can start this way only in the interactive terminal.`);
    if (!userRun) throw new Error(`Only a user message can start ${label}.`);
    if (request || active || learning || swarm || swarmStart) throw new Error("Wait for the current task to finish.");
    modelOf(ctx);
    for (const entry of ctx.sessionManager.getBranch().reverse()) {
      if (entry.type !== "message") continue;
      const { message } = entry;
      if (message.role !== "user") continue;
      if (entry.id === consumed) throw new Error("The user's latest message already started a task.");
      const body =
        typeof message.content === "string"
          ? message.content
          : message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
      if (pattern.test(body)) return { id: entry.id, body };
      break;
    }
    throw new Error(`The user's latest message does not ask for ${label}.`);
  }
  async function run(
    toolCallId: string,
    runId: string,
    ctx: ExtensionToolContext,
    route: Route,
    task: string,
    dir: string,
    mask: Mask,
    abort: AbortSignal | undefined,
    onUpdate: ((update: ReturnType<typeof output>) => void) | undefined,
    scope: { files?: string[]; checks?: string[]; cwd?: string; mention?: string },
  ) {
    active = true;
    uiCtx = ctx;
    const epoch = lifetime;
    const signal = abort ? AbortSignal.any([abort, epoch.signal]) : epoch.signal;
    const mode = route === "Teamwork" ? "teamwork" : "boost";
    const handle = runs.startRun({ id: runId, toolCallId, mode, route, task, dir, cwd: ctx.cwd, mask });
    lastSurface = "run";
    const hasWidget = ctx.hasUI && ctx.mode === "tui" && typeof ctx.ui?.setWidget === "function";
    if (hasWidget) {
      ctx.ui.setWidget("hive-workers", createLiveRunWidget(runs, handle.id, mask, openViewer), {
        placement: "aboveEditor",
      });
    }
    let progressText: string = route;
    let lastEmitAt = 0;
    let updateTimer: ReturnType<typeof setTimeout> | undefined;
    let lastStructure = "";
    const emitUpdate = (immediate = false) => {
      if (signal.aborted || !onUpdate) return;
      const now = Date.now();
      const elapsed = now - lastEmitAt;
      if (immediate || elapsed >= 250) {
        if (updateTimer) {
          clearTimeout(updateTimer);
          updateTimer = undefined;
        }
        lastEmitAt = now;
        onUpdate(output(progressText, { hiveRunId: handle.id }));
        return;
      }
      if (!updateTimer) {
        updateTimer = setTimeout(() => {
          updateTimer = undefined;
          emitUpdate(true);
        }, 250 - elapsed);
        updateTimer.unref();
      }
    };
    const unwatchRun = runs.watch(() => {
      const nextStructure = runs.structureKey(handle.id);
      const changed = nextStructure !== lastStructure;
      lastStructure = nextStructure;
      emitUpdate(changed);
    });
    const progress = (event: string) => {
      progressText = event;
      emitUpdate(false);
    };
    emitUpdate(true);
    const record = usageFor(pi, route === "Teamwork" ? runNames.teamwork : runNames.boost);
    try {
      const { modelThinkingLevels } = pi.getSettings();
      const report =
        route === "Teamwork"
          ? await teamwork(
              ctx,
              task,
              dir,
              signal,
              progress,
              record,
              mask,
              modelThinkingLevels,
              pi,
              scope.cwd,
              pi.events,
              handle.observer,
            )
          : await boost(
              ctx,
              task,
              route,
              dir,
              signal,
              progress,
              record,
              mask,
              { ...scope, registry: pi },
              modelThinkingLevels,
              pi.events,
              handle.observer,
            );
      const blocked = report.startsWith("BLOCKED");
      const aborted =
        route === "Teamwork" && (report.startsWith("PAUSED:") || report === "Interview cancelled; no work dispatched.");
      const status = blocked ? "failed" : aborted ? "aborted" : "completed";
      const persisted = handle.finish(status, {
        summary: report,
        error: blocked ? report : undefined,
      });
      if (persisted && epoch === lifetime) pi.appendEntry?.("hive-run", persisted);
      if (route !== "Teamwork" && blocked) throw new Error(report);
      return output(report, persisted ? { hiveRun: persisted } : {});
    } catch (error) {
      if (runs.get(handle.id)?.status === "running") {
        const persisted = handle.finish(signal.aborted ? "aborted" : "failed", {
          error: signal.aborted ? undefined : maskedError(mask, error),
        });
        if (persisted && epoch === lifetime) pi.appendEntry?.("hive-run", persisted);
      }
      throw error;
    } finally {
      if (updateTimer) clearTimeout(updateTimer);
      unwatchRun();
      if (epoch === lifetime) {
        active = false;
        if (hasWidget && !runs.activeRun()) ctx.ui.setWidget("hive-workers", undefined);
      }
    }
  }
  command("hive-model", "Configure worker models and thinking levels", (_args, ctx) =>
    showModels(ctx, lifetime.signal, pi.getSettings().modelThinkingLevels),
  );
  for (const mode of ["boost", "teamwork"] as const) {
    const runName = runNames[mode];
    const instruction =
      mode === "teamwork"
        ? `Call ${runName} with route Teamwork. Do not solve the task yourself or repeat a failed dispatch.`
        : `Tell the user your route. Use Solo for simple tasks or work outside coding and investigation. Solve those directly. Otherwise call ${runName} first: DeepCoder for implementation or DeepInvestigator for research.`;
    command(
      mode,
      mode === "boost"
        ? "Solve directly or run a coding or investigation pipeline"
        : "Interview, dispatch specialists and verify delivery",
      async (input, ctx) => {
        available(ctx);
        if (swarm) throw new Error("Finish the active swarm first.");
        let task = imageTask(input);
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
        const context = pending.history
          ? "Omit context unless an earlier user message is needed. Only use a verbatim excerpt of that message."
          : "Omit context. There are no earlier user messages.";
        const extra = activate([runName]);
        teamTurn = mode === "teamwork";
        request = pending;
        try {
          pi.sendMessage(
            {
              customType: `hive-${mode}-request`,
              content: `/${mode} ${request.task}\n${instruction} Request ID: ${id}. Hive already has the full task. ${context} Do not delegate by any other mechanism.`,
              display: true,
            },
            { triggerTurn: true },
          );
        } catch (error) {
          if (request === pending) {
            request = undefined;
            teamTurn = false;
            deactivate(extra);
          }
          throw error;
        }
      },
    );
    pi.registerTool({
      name: runName,
      label: mode === "boost" ? "Boost" : "Teamwork",
      description:
        mode === "boost"
          ? "Run /boost. For user-restricted files, pass exact project-relative paths in files. Only unrestricted DeepCoder tasks may include checks. List the exact commands workers may run, or omit checks if shell use is forbidden."
          : "Dispatch the current /teamwork request by ID and return its result.",
      parameters: schema(
        mode === "boost"
          ? {
              id: text,
              route: choices("DeepCoder", "DeepInvestigator"),
              context: text,
              files: strings,
              checks: strings,
              worktree: worktreeParameter,
            }
          : { id: text, route: choices("Teamwork"), context: text, worktree: worktreeParameter },
        ["id", "route"],
      ) as unknown as ToolDefinition["parameters"],
      defaultActive: false,
      // Let Pi finish connecting MCP servers before workers snapshot their tools.
      reachesTools: (input) => (mode === "boost" && Array.isArray(input.files) ? ["read", "edit", "write"] : "all"),
      exposure: "model-only",
      executionMode: "sequential",
      ...createRunToolRenderers({
        registry: runs,
        mode,
        getContext: () => uiCtx,
        getMask: currentMask,
        onOpen: openViewer,
      }),
      async execute(toolCallId, params, abort, onUpdate, ctx) {
        const input = params as Record<string, unknown>;
        const pending = request;
        if (!pending || pending.mode !== mode || input.id !== pending.id || pending.root !== stateRoot(ctx))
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
        // Validate before the request is spent, so a wrong path can be corrected.
        const epoch = lifetime;
        const worktreeSignal = abort ? AbortSignal.any([abort, epoch.signal]) : epoch.signal;
        const cwd =
          input.worktree === undefined ? undefined : await linkedWorktree(ctx, input.worktree, worktreeSignal);
        if (epoch !== lifetime || request !== pending) throw new Error("No matching explicit request.");
        request = undefined;
        return run(
          toolCallId,
          pending.id,
          ctx,
          route as Route,
          task,
          join(pending.root, pending.mode, pending.id),
          mask,
          abort,
          onUpdate,
          {
            files: input.files as string[] | undefined,
            checks: input.checks as string[] | undefined,
            cwd,
          },
        );
      },
    });
  }
  pi.registerTool({
    name: startNames.boost,
    label: "Boost",
    description: "Start Boost only when the user's latest message explicitly asks for Boost.",
    parameters: schema(
      {
        task: text,
        route: choices("DeepCoder", "DeepInvestigator"),
        files: {
          ...strings,
          description:
            "Only if the user limits access to specific files: their exact relative paths. Removes the shell.",
        },
        checks: {
          ...strings,
          description:
            "Exact shell commands workers may run to verify every requirement of a DeepCoder task without files. Omit if the user prohibits shell use.",
        },
        worktree: worktreeParameter,
      },
      ["task", "route"],
    ) as unknown as ToolDefinition["parameters"],
    defaultActive: false,
    reachesTools: (input) => (Array.isArray(input.files) ? ["read", "edit", "write"] : "all"),
    exposure: "model-only",
    executionMode: "sequential",
    ...createRunToolRenderers({
      registry: runs,
      mode: "boost",
      getContext: () => uiCtx,
      getMask: currentMask,
      onOpen: openViewer,
    }),
    async execute(toolCallId, params, abort, onUpdate, ctx) {
      const input = params as Record<string, unknown>;
      const route = input.route;
      if (route !== "DeepCoder" && route !== "DeepInvestigator") throw new Error("Wrong route for this request.");
      const task = string(input.task, "task").trim();
      const epoch = lifetime;
      const latest = latestRequest(ctx, "Boost", /\bboost\b/i);
      const mask = sessionMask(pi, ctx);
      const worktreeSignal = abort ? AbortSignal.any([abort, epoch.signal]) : epoch.signal;
      const cwd = input.worktree === undefined ? undefined : await linkedWorktree(ctx, input.worktree, worktreeSignal);
      if (epoch !== lifetime) throw new Error("Session changed.");
      if (latestRequest(ctx, "Boost", /\bboost\b/i).id !== latest.id)
        throw new Error("The user's latest message changed.");
      consumed = latest.id;
      hiveTurn = true;
      const runId = randomUUID();
      // The user's own wording keeps its constraints and shell limits without becoming the requirement.
      return run(
        toolCallId,
        runId,
        ctx,
        route,
        mask.text(task),
        join(stateRoot(ctx), "boost", runId),
        mask,
        abort,
        onUpdate,
        {
          files: input.files as string[] | undefined,
          checks: input.checks as string[] | undefined,
          cwd,
          mention: mask.text(latest.body),
        },
      );
    },
  });
  pi.registerTool({
    name: startNames.swarm,
    label: "Swarm",
    description:
      "Start a Swarm only when the user's latest message explicitly asks for Swarm. End your turn after calling it.",
    parameters: schema({ task: text }, ["task"]) as unknown as ToolDefinition["parameters"],
    defaultActive: false,
    reachesTools: () => "all",
    exposure: "model-only",
    executionMode: "sequential",
    async execute(_id, params, _signal, _update, ctx) {
      const task = string((params as Record<string, unknown>).task, "task").trim();
      if (!pi.getAllTools().some((tool) => tool.name === swarmRun))
        throw new Error("Pi's tool selection excludes a required tool.");
      const latest = latestRequest(ctx, "Swarm", /\bswarm\b/i);
      const masked = sessionMask(pi, ctx).text(task);
      consumed = latest.id;
      hiveTurn = true;
      // Providers can freeze the tool list per run, so the board starts with the next run. The turn
      // ends normally: Claude Bridge would resume a query parked at this call with the old tools.
      swarmStart = {
        task: masked,
        token: randomUUID(),
        sent: false,
        forbidShell: forbidsShell(latest.body) || forbidsShell(task),
      };
      return output("Swarm starts after this turn. End your turn now.");
    },
  });
  command("learn", "Review a proposed rule or skill from this conversation", async (focus, ctx) => {
    available(ctx);
    if (!ctx.isProjectTrusted()) throw new Error("Learning requires a trusted project.");
    if (!focus && !recent(ctx)) throw new Error("No conversation to learn from.");
    const safeFocus = sessionMask(pi, ctx).text(focus);
    activate([learnTool]);
    learnDir = join(stateRoot(ctx), "learn", randomUUID());
    learning = true;
    try {
      pi.sendMessage(
        { customType: learnMessage, content: learnRequest(safeFocus), display: true, details: { focus: safeFocus } },
        { triggerTurn: true },
      );
    } catch (error) {
      learning = false;
      throw error;
    }
  });
  pi.registerMessageRenderer(learnMessage, renderLearnRequest);
  pi.registerTool(createLearnTool(() => learnDir, currentMask));

  async function board(ctx: ExtensionContext, channel?: string, initialTrace?: string) {
    const id = swarm?.pointer.id ?? restore(ctx)?.id;
    if (!id || !ctx.isProjectTrusted()) throw new Error("No active swarm.");
    if (boardOpen) return;
    viewer.close();
    boardOpen = true;
    try {
      const report = await showBoard(
        ctx,
        id,
        sessionMask(pi, ctx),
        swarm,
        channel,
        pi.getSettings?.().modelThinkingLevels,
        initialTrace,
      );
      if (report) message(report);
    } finally {
      boardOpen = false;
    }
  }
  pi.registerShortcut("alt+w", {
    description: "Hive workers",
    handler: async (ctx) => {
      if (!ctx.isProjectTrusted()) return;
      uiCtx = ctx;
      const running = runs.activeRun();
      if (running) {
        viewer.toggle(ctx, { runId: running.id }, sessionMask(pi, ctx), pi.getSettings?.().modelThinkingLevels);
        return;
      }
      if (swarm) {
        await board(ctx);
        return;
      }
      const latest = runs.latestRun();
      const savedSwarm = restore(ctx);
      if (latest && (lastSurface === "run" || !savedSwarm)) {
        viewer.toggle(ctx, { runId: latest.id }, sessionMask(pi, ctx), pi.getSettings?.().modelThinkingLevels);
        return;
      }
      if (savedSwarm) await board(ctx);
    },
  });
  command("swarm", "Coordinate parallel workers or open the live board", async (args, ctx) => {
    const view = /^board(?:\s+--channel\s+(\S+))?$/.exec(args);
    if (view) return board(ctx, view[1]);
    if (args === "stop") {
      swarmStart = undefined;
      if (swarm) {
        const old = swarm;
        swarm = undefined;
        clearSwarmWidget(ctx);
        deactivate(boardNames);
        pi.appendEntry("hive-swarm", null);
        await old.close();
      } else {
        clearSwarmWidget(ctx);
      }
      return;
    }
    available(ctx);
    if (!ctx.isProjectTrusted()) throw new Error("Swarm requires a trusted project.");
    const mask = sessionMask(pi, ctx);
    const shellBanned = forbidsShell(args);
    args = mask.text(imageTask(args));
    const joinId = /^join\s+(\S+)$/.exec(args)?.[1];
    if (/^board\s+--/.test(args) || args === "join")
      throw new Error("Expected board [--channel <name>] or join <board-id>.");
    if (joinId && swarm) throw new Error("Already in a swarm.");
    if (!args) return board(ctx);
    const addressed = !joinId && args.startsWith("@") && (!swarm || swarm.pointer.actor === "coordinator");
    // Providers can freeze the tool list on the first request. A limited session
    // can still manage a new board, but add must recheck every tool.
    const needsBoard = joinId || addressed || (swarm && swarm.board.snapshot().members.length > 1);
    const extra = activate(boardNames, needsBoard ? undefined : [swarmRun]);
    try {
      const resumed = addressed ? resumeAddressed(ctx, args) : undefined;
      let created = false;
      if (!swarm) {
        const pointer = resumed ?? newSwarm(ctx, args, joinId);
        swarm = new Swarm(pi, pointer, mask);
        created = true;
        lastSurface = "swarm";
        if (!resumed) pi.appendEntry("hive-swarm", pointer);
      }
      if (shellBanned || forbidsShell(args)) swarm.forbidShell();
      if (created) mountSwarmWidget(ctx);
      else uiCtx = ctx;
      const task = resumed
        ? `Resume the existing swarm. Use post_message to address the requested workers, then wait for their replies. Do not create replacements.\n${args}`
        : swarm.pointer.actor === "coordinator"
          ? `${coordinatorPrompt}\nTask: ${args}`
          : `You are @${swarm.pointer.actor}. Check read_board for your assignment. Report results to @coordinator and park using swarm_wait.`;
      pi.sendMessage({ customType: "hive-swarm-request", content: task, display: true }, { triggerTurn: true });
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
      reachesTools: () => "all",
      exposure: "model-only",
      executionMode: "sequential",
      parameters: def.parameters as unknown as ToolDefinition["parameters"],
      async execute(_id, params, signal, _update, ctx) {
        const session = swarm;
        if (!session) throw new Error("Use /swarm first.");
        const input = params as Record<string, unknown>;
        const safe = sessionMask(pi, ctx).json(input);
        const extra = def.name === swarmRun && safe.action === "add" ? activate(boardNames) : [];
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
