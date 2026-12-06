import { Effect } from "effect";
import type { TurnStreamDependencies, TurnStreamServices } from "./types.js";
import { fromPromise } from "../../adapters/effects.js";
import { rateLimitResponse } from "../../adapters/pi/rate-limit.js";
import type { QueryContext } from "./state.js";
import type { AssistantMessageEventStream } from "@earendil-works/pi-ai";
import type { Model } from "@earendil-works/pi-ai";
import type { SimpleStreamOptions } from "@earendil-works/pi-ai";

export function createTurnStream({ diagnostics }: TurnStreamDependencies): TurnStreamServices {
	// Push-based streaming with MCP tool bridge:
	// 1. streamSimple starts a query() and kicks off consumeQuery() in background
	// 2. consumeQuery() iterates the SDK generator, pushing events to currentPiStream
	// 3. On tool_use: ends the current pi stream, nulls it out. The MCP handler
	//    blocks the generator naturally — no events arrive until resolved.
	// 4. Pi executes the tool, calls streamSimple again. We swap in the new stream,
	//    resolve the MCP handler, and the generator unblocks — events flow to new stream.
	//
	// Note: resetTurnState clears turnSawStreamEvent while the generator may still
	// have queued messages from the previous turn. This is safe because step 3 nulls
	// currentPiStream, so any leftover messages hit the `!c.currentPiStream` guard
	// in consumeQuery and are skipped before resetTurnState runs.

	const completedStreams = new WeakSet<object>();

	function markStreamComplete(stream: AssistantMessageEventStream | null): void {
		if (stream) completedStreams.add(stream as object);
	}

	function claimCurrentPiStream(stream: AssistantMessageEventStream, label: string, c: QueryContext, options: SimpleStreamOptions | undefined): void {
		if (c.currentPiStream && !completedStreams.has(c.currentPiStream as object)) {
			diagnostics.debug(`WARNING: currentPiStream overwritten before terminal event (${label}); activeQuery=${Boolean(c.activeQuery)} pendingHandlers=${c.pendingToolCalls.size}`);
		}
		c.currentPiStream = stream;
		c.currentOnResponse = options?.onResponse;
	}

	function ensureTurnStarted(c: QueryContext): void {
		if (!c.turnStarted && c.currentPiStream && c.turnOutput) {
			c.currentPiStream!.push({ type: "start", partial: c.turnOutput });
			c.turnStarted = true;
		}
	}

	function finalizeCurrentStream(c: QueryContext, stopReason?: string): void {
		if (!c.currentPiStream || !c.turnOutput) return;
		diagnostics.debug(`provider: finalizeCurrentStream called, stopReason=${stopReason}, turnOutput=${JSON.stringify({stopReason: c.turnOutput!.stopReason, error: c.turnOutput!.errorMessage})}`);
		if (!c.turnStarted) ensureTurnStarted(c);
		const stream = c.currentPiStream;
		if (c.turnOutput.stopReason === "error") {
			stream!.push({ type: "error", reason: "error", error: c.turnOutput });
		} else {
			const reason = stopReason === "length" ? "length" : "stop";
			stream!.push({ type: "done", reason, message: c.turnOutput });
		}
		markStreamComplete(stream);
		stream!.end();
		c.currentPiStream = null;
	}

	/** Reports to the call that owns the open stream, before its next event, as pi's own
	 *  providers do. A failing consumer must not end the turn it is observing. */
	function reportHeldRateLimit(c: QueryContext, model: Model<any>): Effect.Effect<void> {
		return Effect.gen(function* () {
			const info = c.heldRateLimit;
			const onResponse = c.currentOnResponse;
			if (!info || !c.currentPiStream || !onResponse) return;
			c.heldRateLimit = undefined;
			yield* fromPromise(async () => onResponse(rateLimitResponse(info), model)).pipe(
				Effect.catch((error) => Effect.sync(() => diagnostics.debug("rate limit: onResponse failed", error))),
			);
		});
	}

	return {
		claimCurrentPiStream,
		reportHeldRateLimit,
		ensureTurnStarted,
		finalizeCurrentStream,
		markStreamComplete,
	};
}
