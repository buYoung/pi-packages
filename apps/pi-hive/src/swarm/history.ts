import type { Mask } from "../runtime/masking.ts";
import { type HistoryStep, SessionHistory } from "../runtime/session-history.ts";
import type { Member } from "./board.ts";

export type { HistoryStep as Step };

// Only public conversation content and tool events belonging to this worker are shown.
// A fork may contain a copy of its parent's entire transcript.
export class History {
  private readonly reader: SessionHistory;

  constructor(directory: string, mask: Mask, stateRoot?: string) {
    this.reader = new SessionHistory(directory, mask, stateRoot);
  }

  read(actor: Member): readonly HistoryStep[] {
    return this.reader.read({
      file: actor.file,
      cwd: actor.cwd,
      active: actor.status === "working",
      fork: Boolean(actor.fork),
      requireForkMarker: true,
    });
  }
}
