// Data and operations the /ollama settings panel exchanges with the command that hosts it.
import type { UsageData, UsageStats } from "../usage/api.ts";

export interface PanelToggle {
  enabled: boolean;
  /** A locked toggle is shown but cannot be changed here (for example an environment override). */
  isLocked?: boolean;
  description: string;
}

export interface PanelAccount {
  id: string;
  isSession: boolean;
  isDefault: boolean;
  isDisabled: boolean;
  /** Right-hand summary: key prefix, usage, and availability. */
  summary: string;
  description: string;
}

export interface PanelView {
  usageStatus: PanelToggle;
  webTools: PanelToggle;
  accounts: PanelAccount[];
  problems: { id: string; error: string }[];
}

export interface PanelMessage {
  level: "info" | "warning" | "error";
  text: string;
}

export type AccountAction = "use" | "enable" | "disable" | "reset" | "remove";

export interface PanelUsageEntry {
  id: string;
  isSession: boolean;
  data?: UsageData;
  /** Request statistics, fetched for the session's account only. */
  stats?: UsageStats;
  error?: string;
  isRateLimited?: boolean;
}

export interface PanelUsageReport {
  entries: PanelUsageEntry[];
  checkedAtMs: number;
}

/** Operations the panel triggers; implemented by the /ollama command against real state. */
export interface SettingsPanelActions {
  load(): Promise<PanelView>;
  /** Fresh balances for every account; the panel calls it repeatedly while open. */
  fetchUsageReport(signal: AbortSignal): Promise<PanelUsageReport>;
  setUsageStatus(enabled: boolean): Promise<PanelMessage>;
  setWebTools(enabled: boolean): Promise<PanelMessage>;
  runAccountAction(id: string, action: AccountAction): Promise<PanelMessage>;
  validateAccountId(id: string): string | undefined;
  /** An unused account name offered as the default, e.g. `account-1`. */
  suggestAccountId(): string;
  addAccount(id: string, value: string): Promise<PanelMessage>;
}
