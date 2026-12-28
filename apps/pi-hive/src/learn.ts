import { join } from "node:path";
import {
  getMarkdownTheme,
  type MessageRenderer,
  type ToolDefinition,
  UserMessageComponent,
} from "@earendil-works/pi-coding-agent";
import { Markdown, Text } from "@earendil-works/pi-tui";
import type { Mask } from "./runtime/masking.ts";
import { atomicWrite, schema, string, text } from "./runtime/values.ts";
import { plainText } from "./viewer/screen.ts";

export const learnTool = "learn_propose";
export const learnMessage = "hive-learn-request";

const instructions = `The user ran /learn. Work out with them which behavior from this conversation to keep as a project instruction or skill.

Find the lesson:
- Start with the user's corrections, constraints and preferences, then solutions that worked after a failure. Look for the underlying cause and how widely it applies.
- If nothing is reusable, say so briefly and stop without a proposal.
- Leave out secrets, personal identifiers and one-off details.

Choose where it belongs:
- Constraints that always apply go in the project instruction file Pi loads, such as AGENTS.md or CLAUDE.md.
- Multi-step procedures go in a skill: .agents/skills/<name>/SKILL.md or .pi/skills/<name>/SKILL.md, with name and description in its YAML frontmatter.
- Read the current files first. Prefer a small edit to an existing rule or skill over a new file. Keep each file below 24,000 bytes. Condense or split a file that is close to the limit instead of appending to it.

Propose before changing anything:
- Save the target files, the reason for each change and the exact diffs with ${learnTool}. Call it again to revise the proposal.
- Then reply briefly in the user's language: what would change and why, which files, any decision the user needs to make with your recommendation, and the proposal path. Do not repeat the proposal, its diffs or file contents in the reply.
- Do not change project files in this turn, including through the shell. Apply the proposal only after the user explicitly approves it in a later message, and change only what they approved. Then tell them to run /reload.`;

export function learnRequest(focus: string) {
  return `${instructions}\n\nUser focus: ${focus || "none"}`;
}

// The transcript shows what the user typed. The model receives the instructions.
export const renderLearnRequest: MessageRenderer<{ focus?: string }> = (message, { outputPad }) =>
  new UserMessageComponent(`/learn ${message.details?.focus ?? ""}`.trim(), getMarkdownTheme(), outputPad);

export function createLearnTool(directory: () => string | undefined, getMask: () => Mask) {
  return {
    name: learnTool,
    label: "Learn",
    description: "Save or revise the proposal for the current /learn request as one Markdown document.",
    parameters: schema({ proposal: text }, ["proposal"]) as unknown as ToolDefinition["parameters"],
    defaultActive: false,
    exposure: "model-only",
    executionMode: "sequential",
    renderCall: (_args, theme) => new Text(theme.fg("toolTitle", theme.bold("Learn proposal")), 0, 0),
    renderResult(result, { expanded, isPartial }, theme, context) {
      const output = result.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n");
      if (isPartial || context.isError) return new Text(theme.fg("error", plainText(output)), 0, 0);
      const { proposal } = context.args as { proposal: string };
      const lines = getMask().text(proposal.trim()).split("\n").map(plainText);
      if (expanded) return new Markdown(lines.join("\n"), 0, 0, getMarkdownTheme());
      const count = theme.fg("muted", `learning_proposal.md (${lines.length} lines, `);
      return new Text(`${count}${context.keyHint("app.tools.expand", "to expand")}${theme.fg("muted", ")")}`, 0, 0);
    },
    async execute(_toolCallId, params) {
      const root = directory();
      if (!root) throw new Error("Only /learn can start a proposal.");
      const proposal = string((params as Record<string, unknown>).proposal, "proposal").trim();
      const file = join(root, "learning_proposal.md");
      atomicWrite(file, `${getMask().text(proposal)}\n`);
      return { content: [{ type: "text", text: `Saved ${file}` }], details: {} };
    },
  } satisfies ToolDefinition;
}
