import {
  BUILT_IN_RULE_IDS,
  EMPTY_REDACTION_CONFIG,
  formatIssue,
  type NormalizedRedactionConfig,
  normalizeRedactionConfig,
  PRIVATE_KEY_RULE_ID,
  SENSITIVE_FIELD_RULE_ID,
} from "@buyong/redact";

/** Built-in rules that `disabledRules` can turn off, in catalog order. */
export const SWITCHABLE_RULE_IDS: readonly string[] = Object.freeze([
  ...BUILT_IN_RULE_IDS,
  PRIVATE_KEY_RULE_ID,
  SENSITIVE_FIELD_RULE_ID,
]);

/** Keys pi-redact reads itself; they weaken masking, so only the global file may set them. */
const GLOBAL_ONLY_KEYS = ["enabled", "disabledRules"] as const;

export type SettingsScope = "global" | "project";

/** One settings file's contents after validation. */
export interface SettingsDocument {
  /** `false` turns masking off by default; only the global file may set it. */
  readonly enabled: boolean;
  /** Built-in rule ids that are not applied; only the global file may set them. */
  readonly disabledRules: readonly string[];
  readonly config: NormalizedRedactionConfig;
}

export const EMPTY_SETTINGS_DOCUMENT: SettingsDocument = Object.freeze({
  enabled: true,
  disabledRules: Object.freeze([]),
  config: EMPTY_REDACTION_CONFIG,
});

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Validate parsed JSON for one scope. Any problem rejects the whole document rather than part of it. */
export function parseSettingsDocument(
  input: unknown,
  scope: SettingsScope,
): { readonly document?: SettingsDocument; readonly problems: readonly string[] } {
  if (!isPlainObject(input)) return { problems: ["must be a JSON object"] };
  const problems: string[] = [];
  const { enabled, disabledRules, ...redaction } = input;
  if (scope === "project") {
    for (const key of GLOBAL_ONLY_KEYS)
      if (key in input) problems.push(`${key}: is allowed only in the global settings file`);
  }
  if (enabled !== undefined && typeof enabled !== "boolean") problems.push("enabled: must be true or false");
  let disabled: string[] = [];
  if (disabledRules !== undefined) {
    if (!Array.isArray(disabledRules)) problems.push("disabledRules: must be an array");
    else
      disabledRules.forEach((ruleId: unknown, index) => {
        if (typeof ruleId !== "string" || !SWITCHABLE_RULE_IDS.includes(ruleId))
          problems.push(`disabledRules[${index}]: is not a built-in rule id`);
      });
    if (Array.isArray(disabledRules)) disabled = [...new Set(disabledRules.filter((id) => typeof id === "string"))];
  }
  const { config, issues } = normalizeRedactionConfig(redaction);
  problems.push(...issues.map(formatIssue));
  if (problems.length) return { problems };
  return {
    document: Object.freeze({ enabled: enabled !== false, disabledRules: Object.freeze(disabled), config }),
    problems: [],
  };
}

/** The JSON written for a document: defaults and empty lists are left out. */
export function serializeSettingsDocument(document: SettingsDocument): string {
  const output: Record<string, unknown> = {};
  if (!document.enabled) output.enabled = false;
  if (document.disabledRules.length) output.disabledRules = document.disabledRules;
  const { sensitiveFields, rules, exceptions, piiEntities } = document.config;
  if (sensitiveFields.length) output.sensitiveFields = sensitiveFields;
  if (rules.length) output.rules = rules;
  if (exceptions.length) output.exceptions = exceptions;
  if (piiEntities.length) output.piiEntities = piiEntities;
  return `${JSON.stringify(output, null, 2)}\n`;
}
