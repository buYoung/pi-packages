import { type ExtensionAPI, getAgentDir } from "@earendil-works/pi-coding-agent";
import { Effect } from "effect";
import type { AnalyticsSession } from "../analytics/session.js";
import type { MaskingSession } from "../masking/session.js";
import { loadSettingsEffect } from "../settings/layers.js";
import { restoreSessionChoice } from "../settings/session-choice.js";
import type { SessionFeedback } from "./feedback.js";

/** Restore the active branch and settings before publishing the new session's status. */
export function registerSessionLifecycle(
  pi: ExtensionAPI,
  masking: Pick<MaskingSession, "snapshot" | "setSessionChoice" | "configure" | "requests" | "isEnabled">,
  analytics: Pick<AnalyticsSession, "close">,
  feedback: SessionFeedback,
): void {
  let detach: (() => void) | undefined;
  pi.on("session_start", (_event, ctx) =>
    Effect.runPromise(
      Effect.gen(function* () {
        feedback.reset();
        yield* analytics.close;
        yield* masking.setSessionChoice(restoreSessionChoice(ctx.sessionManager.getBranch()));
        const loaded = yield* loadSettingsEffect({
          agentDir: getAgentDir(),
          cwd: ctx.cwd,
          isProjectTrusted: ctx.isProjectTrusted(),
        });
        yield* masking.configure(loaded);
        detach?.();
        const sessionId = ctx.sessionManager.getSessionId();
        // Nested model requests bypass Pi's context hooks. Share only a live masking operation.
        detach = pi.events.on("pi-redact:worker-mask", (query) => {
          if (
            !query ||
            typeof query !== "object" ||
            !("sessionId" in query) ||
            query.sessionId !== sessionId ||
            !("provide" in query) ||
            typeof query.provide !== "function"
          )
            return;
          query.provide((value: unknown, filePath?: string) => {
            if (!Effect.runSync(masking.isEnabled)) return value;
            return Effect.runSync(
              masking.requests((engine) =>
                typeof value === "string" ? engine.maskText(value, filePath) : engine.maskJson(value),
              ),
            );
          });
        });
        feedback.statusBar(ctx, yield* masking.snapshot);
        for (const problem of loaded.problems) feedback.report(ctx, problem, "warning");
      }),
    ),
  );

  pi.on("session_tree", (_event, ctx) => {
    Effect.runSync(
      Effect.gen(function* () {
        yield* masking.setSessionChoice(restoreSessionChoice(ctx.sessionManager.getBranch()));
        feedback.statusBar(ctx, yield* masking.snapshot);
      }),
    );
  });

  pi.on("session_shutdown", () => {
    detach?.();
    detach = undefined;
    Effect.runSync(analytics.close);
  });
}
