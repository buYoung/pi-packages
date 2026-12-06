import type { Theme } from "@earendil-works/pi-coding-agent";
import { type Component, type Focusable, Input, truncateToWidth } from "@earendil-works/pi-tui";
import { SecretInput } from "./secret-input.ts";
import type { PanelMessage, SettingsPanelActions } from "./types.ts";

interface AddResult {
  message: PanelMessage;
  accountId?: string;
}

/** Longest name rendered as typed; anything longer, or with a dot, is probably a pasted key. */
const MAX_VISIBLE_NAME_LENGTH = 32;
const looksLikeKey = (value: string) => value.length > MAX_VISIBLE_NAME_LENGTH || value.includes(".");

/**
 * The key comes first so the field most likely to receive a pasted key is always
 * masked; the account name follows, with an unused default used when left empty.
 */
export class AddAccountForm implements Component, Focusable {
  private readonly keyInput: SecretInput;
  private readonly nameInput: Input;
  private readonly suggestedName: string;
  private readonly theme: Theme;
  private readonly actions: Pick<SettingsPanelActions, "validateAccountId" | "suggestAccountId" | "addAccount">;
  private readonly finish: (result: AddResult | undefined) => void;
  private readonly rerender: () => void;
  private readonly keyPrefixLength: number;
  private step: "key" | "name" | "saving" = "key";
  private key = "";
  private accountId = "";
  private error: string | undefined;
  private isFocused = false;

  constructor(
    theme: Theme,
    actions: Pick<SettingsPanelActions, "validateAccountId" | "suggestAccountId" | "addAccount">,
    keyPrefixLength: number,
    finish: (result: AddResult | undefined) => void,
    rerender: () => void,
  ) {
    this.theme = theme;
    this.actions = actions;
    this.keyPrefixLength = keyPrefixLength;
    this.finish = finish;
    this.rerender = rerender;
    this.keyInput = new SecretInput(
      "Paste the Ollama Cloud API key, or a $ENV/!command reference",
      theme,
      (value) => this.submitKey(value),
      { visiblePrefixLength: keyPrefixLength },
    );
    this.suggestedName = actions.suggestAccountId();
    this.nameInput = new Input({
      placeholder: `${this.suggestedName} (Enter to use)`,
      placeholderStyle: (text) => theme.fg("dim", text),
    });
    this.nameInput.onSubmit = (value) => this.submitName(value);
    this.nameInput.onEscape = () => finish(undefined);
  }

  get focused(): boolean {
    return this.isFocused;
  }

  set focused(value: boolean) {
    this.isFocused = value;
    this.keyInput.focused = value && this.step === "key";
    this.nameInput.focused = value && this.step === "name";
  }

  private submitKey(value: string | undefined) {
    if (value === undefined) {
      this.finish(undefined);
      return;
    }
    if (!value.trim()) {
      this.error = "Enter an API key or reference, or press Esc to cancel.";
      return;
    }
    this.key = value.trim();
    this.error = undefined;
    this.step = "name";
    this.focused = this.isFocused;
  }

  private submitName(value: string) {
    const id = value.trim() || this.suggestedName;
    const error = this.actions.validateAccountId(id);
    if (error) {
      this.error = looksLikeKey(id)
        ? "That looks like an API key. This field is the account name, for example work."
        : error;
      return;
    }
    this.accountId = id;
    this.step = "saving";
    this.error = undefined;
    this.focused = this.isFocused;
    this.rerender();
    this.actions.addAccount(id, this.key).then(
      (message) => this.finish({ message, accountId: message.level === "error" ? undefined : id }),
      (error: unknown) =>
        this.finish({ message: { level: "error", text: error instanceof Error ? error.message : String(error) } }),
    );
  }

  handleInput(data: string): void {
    if (this.step === "key") this.keyInput.handleInput(data);
    else if (this.step === "name") this.nameInput.handleInput(data);
  }

  private renderName(width: number): string[] {
    const value = this.nameInput.getValue();
    if (!looksLikeKey(value)) return this.nameInput.render(width);
    // Never echo a pasted key in full, even in the name field.
    const masked = `${value.slice(0, this.keyPrefixLength)}${"•".repeat(Math.max(value.length - this.keyPrefixLength, 0))}`;
    return [truncateToWidth(`> ${masked}`, width, "")];
  }

  render(width: number): string[] {
    const lines = [truncateToWidth(this.theme.fg("accent", "Add Ollama Cloud account"), width)];
    if (this.step === "key") {
      lines.push(...this.keyInput.render(width));
    } else if (this.step === "name") {
      lines.push(
        truncateToWidth("Account name (1-32 lowercase letters, digits, - or _):", width),
        ...this.renderName(width),
        truncateToWidth(this.theme.fg("dim", "Enter saves, Esc cancels."), width),
      );
    } else {
      lines.push(truncateToWidth(`Saving "${this.accountId}" and checking its balance…`, width));
    }
    if (this.error) lines.push(truncateToWidth(this.theme.fg("error", this.error), width));
    return lines;
  }

  invalidate(): void {
    this.keyInput.invalidate();
    this.nameInput.invalidate();
  }
}
