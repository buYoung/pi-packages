import { getSettingsListTheme, type Theme } from "@earendil-works/pi-coding-agent";
import {
  type Component,
  type Focusable,
  type SettingItem,
  SettingsList,
  truncateToWidth,
} from "@earendil-works/pi-tui";
import { Effect } from "effect";
import { fromPromise, fromSync } from "../shared/effects.ts";
import { formatUsageDetails, formatUsageStatusColored } from "../usage/api.ts";
import { AccountMenu } from "./account-menu.ts";
import { AddAccountForm } from "./add-account-form.ts";
import type {
  PanelAccount,
  PanelMessage,
  PanelToggle,
  PanelUsageReport,
  PanelView,
  SettingsPanelActions,
} from "./types.ts";

/** Usage report refresh interval while the panel is open. */
export const USAGE_REPORT_INTERVAL_MS = 5_000;
/** Delay after a rate-limited balance check. */
export const USAGE_REPORT_BACKOFF_MS = 30_000;

export interface PanelRenderer {
  requestRender(): void;
}

const ON = "on";
const OFF = "off";
const MAX_VISIBLE_ITEMS = 14;
const ADD_ITEM_ID = "add";
const accountItemId = (id: string) => `account:${id}`;

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function messageColor(level: PanelMessage["level"]) {
  return level === "error" ? "error" : level === "warning" ? "warning" : "accent";
}

function shapeOf(view: PanelView): string {
  return JSON.stringify([view.accounts.map((account) => account.id), view.problems.map((problem) => problem.id)]);
}

export interface SettingsPanelOptions {
  renderer: PanelRenderer;
  theme: Theme;
  view: PanelView;
  actions: SettingsPanelActions;
  done: () => void;
  /** Leading key characters shown while adding an account. */
  keyPrefixLength: number;
  reportIntervalMs?: number;
  rateLimitedIntervalMs?: number;
}

/**
 * `/ollama` settings panel: a live usage report under the title, the usage
 * status bar and web tools toggles, and the account list with per-account
 * actions and account adding. The report refreshes only while the panel is open.
 */
export class OllamaSettingsPanel implements Component, Focusable {
  private readonly renderer: PanelRenderer;
  private readonly theme: Theme;
  private readonly actions: SettingsPanelActions;
  private readonly done: () => void;
  private readonly keyPrefixLength: number;
  private readonly reportIntervalMs: number;
  private readonly rateLimitedIntervalMs: number;
  private readonly items = new Map<string, SettingItem>();
  private view: PanelView;
  private list: SettingsList;
  private form: (Component & Partial<Focusable>) | undefined;
  private pendingView: PanelView | undefined;
  private message: PanelMessage | undefined;
  private report: PanelUsageReport | undefined;
  private reportError: string | undefined;
  private reportTimer: ReturnType<typeof setTimeout> | undefined;
  private reportAbort: AbortController | undefined;
  private nextReportDelayMs: number;
  private isFocused = false;
  private isClosed = false;

  constructor(options: SettingsPanelOptions) {
    this.renderer = options.renderer;
    this.theme = options.theme;
    this.actions = options.actions;
    this.done = options.done;
    this.keyPrefixLength = options.keyPrefixLength;
    this.reportIntervalMs = options.reportIntervalMs ?? USAGE_REPORT_INTERVAL_MS;
    this.rateLimitedIntervalMs = options.rateLimitedIntervalMs ?? USAGE_REPORT_BACKOFF_MS;
    this.nextReportDelayMs = this.reportIntervalMs;
    this.view = options.view;
    this.list = this.buildList();
    void this.refreshReport();
  }

  get focused(): boolean {
    return this.isFocused;
  }

  set focused(value: boolean) {
    this.isFocused = value;
    if (this.form && "focused" in this.form) this.form.focused = value;
  }

  private toggleItem(id: string, label: string, toggle: PanelToggle): SettingItem {
    return {
      id,
      label,
      currentValue: toggle.enabled ? ON : OFF,
      values: toggle.isLocked ? undefined : [ON, OFF],
      description: toggle.description,
    };
  }

  private buildList(selectedId?: string): SettingsList {
    this.items.clear();
    const items: SettingItem[] = [
      this.toggleItem("usageStatus", "Usage status bar", this.view.usageStatus),
      this.toggleItem("webTools", "Web tools", this.view.webTools),
    ];
    for (const account of this.view.accounts) {
      items.push({
        id: accountItemId(account.id),
        label: `${account.id}${account.isSession ? " *" : ""}`,
        currentValue: account.summary,
        description: account.description,
        submenu: (_value, close) => this.openAccountMenu(account, close),
      });
    }
    for (const problem of this.view.problems) {
      items.push({
        id: `problem:${problem.id}`,
        label: problem.id,
        currentValue: "unusable",
        description: problem.error,
      });
    }
    items.push({
      id: ADD_ITEM_ID,
      label: "+ Add account",
      currentValue: "",
      description: "Store another Ollama Cloud API key. New sessions take accounts in turn; each session keeps one.",
      submenu: (_value, close) => this.openAddForm(close),
    });
    for (const item of items) this.items.set(item.id, item);
    const list = new SettingsList(
      items,
      Math.min(items.length, MAX_VISIBLE_ITEMS),
      getSettingsListTheme(),
      (id, value) => this.onToggle(id, value),
      () => this.close(),
    );
    if (selectedId) list.selectItem(selectedId);
    return list;
  }

  /** Update values in place so the cursor stays put; rebuild only when accounts were added or removed. */
  private applyView(view: PanelView, selectedId?: string) {
    if (this.form) {
      this.pendingView = view;
      return;
    }
    const isSameShape = shapeOf(view) === shapeOf(this.view);
    this.view = view;
    if (!isSameShape) {
      this.list = this.buildList(selectedId);
    } else {
      const update = (id: string, value: Partial<SettingItem>) => {
        const item = this.items.get(id);
        if (item) Object.assign(item, value);
      };
      const toggles = [
        ["usageStatus", view.usageStatus],
        ["webTools", view.webTools],
      ] as const;
      for (const [id, toggle] of toggles) {
        update(id, {
          currentValue: toggle.enabled ? ON : OFF,
          values: toggle.isLocked ? undefined : [ON, OFF],
          description: toggle.description,
        });
      }
      for (const account of view.accounts) {
        update(accountItemId(account.id), {
          label: `${account.id}${account.isSession ? " *" : ""}`,
          currentValue: account.summary,
          description: account.description,
          submenu: (_value, close) => this.openAccountMenu(account, close),
        });
      }
      this.list.invalidate();
    }
    this.renderer.requestRender();
  }

  private applyPendingView() {
    const pending = this.pendingView;
    this.pendingView = undefined;
    if (pending) this.applyView(pending);
    else this.renderer.requestRender();
  }

  private async reload(selectedId?: string) {
    try {
      const view = await this.actions.load();
      if (!this.isClosed) this.applyView(view, selectedId);
    } catch (error) {
      if (this.isClosed) return;
      this.message = { level: "error", text: errorText(error) };
      this.renderer.requestRender();
    }
  }

  /** One report cycle, then schedule the next; a slow check delays the next one instead of overlapping it. */
  private async refreshReport() {
    this.reportTimer = undefined;
    if (this.isClosed) return;
    const controller = new AbortController();
    this.reportAbort = controller;
    let delayMs = this.reportIntervalMs;
    await Effect.runPromise(
      fromPromise(() => this.actions.fetchUsageReport(controller.signal)).pipe(
        Effect.flatMap((report) =>
          fromPromise(async () => {
            if (this.isClosed) return;
            this.report = report;
            this.reportError = undefined;
            if (report.entries.some((entry) => entry.isRateLimited)) delayMs = this.rateLimitedIntervalMs;
            // Account rows show the balances the report just recorded.
            await this.reload();
          }),
        ),
        Effect.catch((error) =>
          fromSync(() => {
            if (!this.isClosed) this.reportError = errorText(error);
          }),
        ),
        Effect.ensuring(
          Effect.sync(() => {
            if (this.reportAbort === controller) this.reportAbort = undefined;
          }),
        ),
      ),
    );
    if (this.isClosed) return;
    this.nextReportDelayMs = delayMs;
    this.renderer.requestRender();
    const timer = setTimeout(() => void this.refreshReport(), delayMs);
    // An open panel must not keep Pi alive on exit.
    timer.unref?.();
    this.reportTimer = timer;
  }

  private stopReport() {
    if (this.reportTimer) clearTimeout(this.reportTimer);
    this.reportTimer = undefined;
    this.reportAbort?.abort();
    this.reportAbort = undefined;
  }

  private renderReport(width: number): string[] {
    const report = this.report;
    if (!report) return [truncateToWidth(this.theme.fg("dim", "  Checking usage…"), width)];
    const names = report.entries.map((entry) => `${entry.id}${entry.isSession ? " *" : ""}`);
    const nameWidth = Math.min(Math.max(...names.map((name) => name.length), 4), 24);
    const indent = " ".repeat(nameWidth + 4);
    const lines: string[] = [];
    report.entries.forEach((entry, index) => {
      const name = names[index].padEnd(nameWidth);
      if (entry.error) {
        const color = entry.isRateLimited ? "warning" : "error";
        lines.push(truncateToWidth(`  ${name}  ${this.theme.fg(color, entry.error)}`, width));
        return;
      }
      const bars = entry.data ? formatUsageStatusColored(this.theme, entry.data) : "";
      lines.push(truncateToWidth(`  ${name}  ${bars || this.theme.fg("dim", "no quota data")}`, width));
      const details = entry.data ? formatUsageDetails(entry.data, entry.stats).join(" · ") : "";
      if (details) lines.push(truncateToWidth(this.theme.fg("dim", `${indent}${details}`), width));
    });
    const checkedAt = new Date(report.checkedAtMs).toTimeString().slice(0, 8);
    const seconds = Math.round(this.nextReportDelayMs / 1000);
    const cadence =
      this.nextReportDelayMs > this.reportIntervalMs
        ? `rate limited, next check in ${seconds}s`
        : `refreshes every ${seconds}s while open`;
    lines.push(truncateToWidth(this.theme.fg("dim", `  Updated ${checkedAt} · ${cadence}`), width));
    if (this.reportError) lines.push(truncateToWidth(this.theme.fg("error", `  ${this.reportError}`), width));
    return lines;
  }

  private async perform(task: () => Promise<PanelMessage>, selectedId?: string) {
    this.message = { level: "info", text: "Working…" };
    this.renderer.requestRender();
    let message: PanelMessage;
    try {
      message = await task();
    } catch (error) {
      message = { level: "error", text: errorText(error) };
    }
    if (this.isClosed) return;
    this.message = message;
    await this.reload(selectedId);
  }

  private onToggle(id: string, value: string) {
    if (id === "usageStatus") void this.perform(() => this.actions.setUsageStatus(value === ON));
    else if (id === "webTools") void this.perform(() => this.actions.setWebTools(value === ON));
  }

  private openAccountMenu(account: PanelAccount, close: () => void): Component {
    const menu = new AccountMenu(account, this.theme, (action) => {
      this.form = undefined;
      close();
      if (!action) {
        this.applyPendingView();
        return;
      }
      const selectedId = action === "remove" ? ADD_ITEM_ID : accountItemId(account.id);
      void this.perform(() => this.actions.runAccountAction(account.id, action), selectedId);
    });
    this.form = menu;
    return menu;
  }

  private openAddForm(close: () => void): Component {
    const form = new AddAccountForm(
      this.theme,
      this.actions,
      this.keyPrefixLength,
      (result) => {
        this.form = undefined;
        close();
        if (!result) {
          this.applyPendingView();
          return;
        }
        this.message = result.message;
        void this.reload(result.accountId ? accountItemId(result.accountId) : ADD_ITEM_ID);
      },
      () => this.renderer.requestRender(),
    );
    form.focused = this.isFocused;
    this.form = form;
    return form;
  }

  private close() {
    if (this.isClosed) return;
    this.isClosed = true;
    this.stopReport();
    this.done();
  }

  render(width: number): string[] {
    const lines = [truncateToWidth(this.theme.fg("accent", this.theme.bold("Ollama Cloud")), width)];
    lines.push(...this.renderReport(width), "");
    lines.push(...this.list.render(width));
    if (this.message) {
      lines.push("", truncateToWidth(this.theme.fg(messageColor(this.message.level), this.message.text), width));
    }
    return lines;
  }

  handleInput(data: string): void {
    this.list.handleInput(data);
    this.renderer.requestRender();
  }

  invalidate(): void {
    this.list.invalidate();
  }

  dispose(): void {
    this.isClosed = true;
    this.stopReport();
  }
}
