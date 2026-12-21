import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import {
  type ExtensionCommandContext,
  getSelectListTheme,
  getSettingsListTheme,
} from "@earendil-works/pi-coding-agent";
import {
  getKeybindings,
  getSelectPageIndex,
  replaceControlCharacters,
  SelectList,
  type SettingItem,
  SettingsList,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from "@earendil-works/pi-tui";
import { type Model, type ModelLevels, modelKey, workerThinking } from "../runtime/model.ts";
import {
  groups,
  preferences,
  type Scope,
  type Selection,
  type Slot,
  saveSelection,
  selectedModels,
} from "./preferences.ts";

function singleLine(text: string) {
  return replaceControlCharacters(stripTerminalSequences(text).replace(/[\r\n]+/g, " "));
}

function label(model: Model) {
  return singleLine(`${model.id} [${model.provider}]`);
}

function modelMenu(
  ctx: ExtensionCommandContext,
  current: Selection | undefined,
  modelLevels: ModelLevels | undefined,
  select: (choice?: Selection) => void,
  back: () => void,
  title: (value?: string) => void,
) {
  const models = selectedModels(ctx);
  const key = current ? modelKey(current.model) : "inherit";
  const rows: SettingItem[] = [{ id: "inherit", label: "Inherit", currentValue: current ? "" : "✓", values: [""] }];
  for (const [id, model] of models) {
    const levels = getSupportedThinkingLevels(model);
    const name = singleLine(model.name && model.name !== model.id ? `${id} · ${model.name}` : id);
    const row: SettingItem = { id, label: name, currentValue: id === key ? "✓" : "" };
    if (levels.length <= 1) row.values = [""];
    else
      row.submenu = (_, close) => {
        title(label(model));
        const options = [
          { value: "default", label: `Default (${workerThinking(ctx, model, modelLevels)})` },
          ...levels.map((level) => ({ value: level, label: level })),
        ];
        const list = new SelectList(options, options.length, getSelectListTheme());
        const selected = id === key ? current?.thinkingLevel : undefined;
        list.setSelectedIndex(options.findIndex((o) => o.value === (selected ?? "default")));
        list.onCancel = () => {
          title();
          close();
        };
        list.onSelect = ({ value }) => select({ model, thinkingLevel: levels.find((level) => level === value) });
        return list;
      };
    rows.push(row);
  }
  const list = new SettingsList(
    rows,
    10,
    getSettingsListTheme(),
    (id) => {
      const model = models.get(id);
      select(model ? { model } : undefined);
    },
    back,
    { enableSearch: true },
  );
  list.selectItem(key);
  return list;
}

const fallback = "Applies to roles without a model.";
const descriptions: Record<Slot, string> = {
  boost: fallback,
  "boost.coordinator": "Flags unfinished work and risks.",
  "boost.worker": "Orchestrates and runs coding or investigation passes (and parallel sub-workers).",
  "boost.improvement": "Runs adversarial review and fixes gaps in the first pass.",
  "boost.verifier": "Checks changes or sources independently.",
  swarm: fallback,
  "swarm.worker": "Handles one part of the shared task.",
  "swarm.helper": "Takes a subtask from another worker.",
  "swarm.verifier": "Checks other workers' results.",
  teamwork: fallback,
  "teamwork.planning": "Clarifies the task and assigns work.",
  "teamwork.work": "Investigates or implements a solution.",
  "teamwork.checks": "Writes and runs canonical build and test checks.",
  "teamwork.review": "Reviews specs, audits code, and challenges edge cases.",
  "teamwork.synthesis": "Combines findings into one answer.",
};

const descriptionWidth = Math.max(...Object.values(descriptions).map((text) => visibleWidth(text)));

interface Row {
  label: string;
  group?: string;
  slot?: Slot;
}

function modelRows(project: boolean) {
  const rows: Row[] = project ? [{ label: "Scope" }] : [];
  for (const [group, roles] of Object.entries(groups)) {
    for (const [slot, label] of Object.entries(roles)) rows.push({ group, label, slot: slot as Slot });
  }
  return rows;
}

function renderTree(rows: Row[], selected: number, value: (row: Row) => string, width: number, height: number) {
  const style = getSettingsListTheme();
  const lines: string[] = [];
  const column = Math.max(...rows.map((row) => row.label.length)) + 2;
  const values = rows.map(value);
  const valueWidth = Math.max(...values.map((text) => visibleWidth(text)));
  const inline = visibleWidth(style.cursor) + column + 2 + valueWidth + 2 + descriptionWidth <= width;
  let active = 0;
  for (const [index, row] of rows.entries()) {
    if (row.group && row.group !== rows[index - 1]?.group) lines.push(`  ${row.group}`);
    const focused = index === selected;
    if (focused) active = lines.length;
    const prefix = focused ? style.cursor : "  ";
    const label = (row.slot ? "  " : "") + row.label;
    const model = values[index];
    let line = `${prefix}${style.label(label.padEnd(column), focused)}  ${style.value(model, focused)}`;
    if (inline && row.slot) {
      line += " ".repeat(valueWidth - visibleWidth(model) + 2) + style.description(descriptions[row.slot]);
    }
    lines.push(line);
  }
  const slot = rows[selected].slot;
  const detail =
    !inline && slot
      ? wrapTextWithAnsi(descriptions[slot], Math.max(1, width))
          .slice(0, height - 1)
          .map(style.description)
      : [];
  const visible = height - detail.length;
  const start = Math.max(0, Math.min(active - Math.floor(visible / 2), lines.length - visible));
  return [...lines.slice(start, start + visible), ...detail].map((line) => truncateToWidth(line, width));
}

export async function showModels(ctx: ExtensionCommandContext, signal: AbortSignal, modelLevels?: ModelLevels) {
  if (!ctx.hasUI || ctx.mode !== "tui") throw new Error("Model settings require the interactive terminal.");
  signal.throwIfAborted();
  let config = preferences(ctx);
  let scope: Scope = ctx.isProjectTrusted() ? "Project" : "Global";
  const rows = modelRows(scope === "Project");
  const failure = await ctx.ui.custom<Error | undefined>((tui, theme, _keys, done) => {
    const exit = () => done(undefined);
    signal.addEventListener("abort", exit, { once: true });
    const home = "Pi Hive · Models";
    let heading = home;
    let selected = 0;
    let picker: SettingsList | undefined;
    const value = ({ slot }: Row) => {
      if (!slot) return scope;
      const choice = config.resolve(slot, scope);
      if (!choice) return "Auto";
      const level = workerThinking(ctx, choice.model, modelLevels, choice.thinkingLevel);
      return `${config.own(scope, slot) ? "" : "↳ "}${label(choice.model)} · ${level}`;
    };
    const close = () => {
      picker = undefined;
      heading = home;
    };
    function open({ slot, group, label: role }: Row) {
      if (!slot) {
        scope = scope === "Project" ? "Global" : "Project";
        return;
      }
      const pick = `${scope} · ${group} · ${role}`;
      heading = pick;
      picker = modelMenu(
        ctx,
        config.own(scope, slot),
        modelLevels,
        (choice) => {
          if (signal.aborted) return;
          try {
            saveSelection(ctx, scope, slot, choice);
            config = preferences(ctx);
            close();
          } catch (error) {
            done(error instanceof Error ? error : new Error(String(error)));
          }
        },
        close,
        (model) => {
          heading = model ? `${model} · Thinking level` : pick;
        },
      );
    }
    const height = () => Math.max(1, tui.terminal.rows - 4);
    return {
      capturesViewportInput: true,
      render(width: number) {
        const lines = picker ? picker.render(width) : renderTree(rows, selected, value, width, height());
        return [truncateToWidth(theme.fg("accent", heading), width), ...lines];
      },
      handleInput(data: string) {
        if (signal.aborted) return;
        if (picker) return picker.handleInput(data);
        const keys = getKeybindings();
        if (keys.matches(data, "tui.select.cancel")) return exit();
        if (keys.matches(data, "tui.select.confirm") || data === " ") return open(rows[selected]);
        if (keys.matches(data, "tui.select.up")) selected = (selected + rows.length - 1) % rows.length;
        else if (keys.matches(data, "tui.select.down")) selected = (selected + 1) % rows.length;
        else selected = getSelectPageIndex(keys, data, selected, rows.length, height()) ?? selected;
      },
      invalidate: () => picker?.invalidate(),
      dispose: () => signal.removeEventListener("abort", exit),
    };
  });
  if (failure) throw failure;
}
