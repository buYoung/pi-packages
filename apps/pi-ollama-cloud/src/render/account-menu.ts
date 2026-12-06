import { getSelectListTheme, type Theme } from "@earendil-works/pi-coding-agent";
import { type Component, getKeybindings, type SelectItem, SelectList, truncateToWidth } from "@earendil-works/pi-tui";
import type { AccountAction, PanelAccount } from "./types.ts";

/** Actions for one account; removal asks for confirmation first. */
export class AccountMenu implements Component {
  private readonly list: SelectList;
  private readonly account: PanelAccount;
  private readonly theme: Theme;
  private readonly finish: (action: AccountAction | undefined) => void;
  private isConfirmingRemoval = false;

  constructor(account: PanelAccount, theme: Theme, finish: (action: AccountAction | undefined) => void) {
    this.account = account;
    this.theme = theme;
    this.finish = finish;
    const items: SelectItem[] = [];
    if (!account.isSession && !account.isDisabled) {
      items.push({ value: "use", label: "Use for this session", description: "Bind this session to the account" });
    }
    items.push(
      account.isDisabled
        ? { value: "enable", label: "Enable", description: "Include the account in the rotation again" }
        : { value: "disable", label: "Disable", description: "Skip the account in the rotation" },
      { value: "reset", label: "Clear limit markers", description: "Forget usage-limit and rejected-key markers" },
    );
    if (!account.isDefault) {
      items.push({ value: "remove", label: "Remove account", description: "Delete it from the accounts file" });
    }
    this.list = new SelectList(items, items.length, getSelectListTheme());
    this.list.onSelect = (item) => {
      if (item.value === "remove") this.isConfirmingRemoval = true;
      else finish(item.value as AccountAction);
    };
    this.list.onCancel = () => finish(undefined);
  }

  render(width: number): string[] {
    const title = truncateToWidth(this.theme.fg("accent", `Account ${this.account.id}`), width);
    if (this.isConfirmingRemoval) {
      return [
        title,
        truncateToWidth(`Remove "${this.account.id}" from the accounts file?`, width),
        truncateToWidth(this.theme.fg("dim", "Enter removes it, Esc keeps it."), width),
      ];
    }
    return [title, ...this.list.render(width)];
  }

  handleInput(data: string): void {
    if (this.isConfirmingRemoval) {
      const keys = getKeybindings();
      if (keys.matches(data, "tui.select.confirm")) this.finish("remove");
      else if (keys.matches(data, "tui.select.cancel")) this.isConfirmingRemoval = false;
      return;
    }
    this.list.handleInput(data);
  }

  invalidate(): void {
    this.list.invalidate();
  }
}
