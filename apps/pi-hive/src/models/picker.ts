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
} from "@earendil-works/pi-tui";
import { type Model, modelKey } from "../runtime/model.ts";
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
          { value: "default", label: "Default" },
          ...levels.map((level) => ({ value: level, label: level })),
        ];
        const list = new SelectList(options, options.length, getSelectListTheme());
        list.setSelectedIndex(id === key ? options.findIndex((o) => o.value === current?.thinkingLevel) : 0);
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
  let active = 0;
  for (const [index, row] of rows.entries()) {
    if (row.group && row.group !== rows[index - 1]?.group) lines.push(`  ${row.group}`);
    const focused = index === selected;
    if (focused) active = lines.length;
    const prefix = focused ? style.cursor : "  ";
    const label = (row.slot ? "  " : "") + row.label;
    lines.push(`${prefix}${style.label(label.padEnd(column), focused)}  ${style.value(value(row), focused)}`);
  }
  const start = Math.max(0, Math.min(active - Math.floor(height / 2), lines.length - height));
  return lines.slice(start, start + height).map((line) => truncateToWidth(line, width));
}

export async function showModels(ctx: ExtensionCommandContext, signal: AbortSignal) {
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
      const level = choice.thinkingLevel ? ` · ${choice.thinkingLevel}` : "";
      return `${config.own(scope, slot) ? "" : "↳ "}${label(choice.model)}${level}`;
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
