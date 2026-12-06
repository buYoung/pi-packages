import {
  type NormalizedRedactionConfig,
  normalizeFieldName,
  normalizeRedactionConfig,
  PRIVATE_KEY_RULE_ID,
  piiRuleId,
  type RedactionConfigIssue,
  type RedactionExceptionConfig,
  type RedactionRuleConfig,
  SENSITIVE_FIELD_RULE_ID,
} from "@buyong/redact";
import { type SettingsDocument, SWITCHABLE_RULE_IDS } from "../settings/document.js";
import type { BuildResult } from "./list-editor.js";

/** What each built-in rule masks, shown beside its switch in `/redact-custom`. */
export const RULE_DESCRIPTIONS: Readonly<Record<string, string>> = {
  "token.aws-access-key": "AWS access key ids: AKIA or ASIA and 16 uppercase letters or digits.",
  "token.github": "GitHub tokens: ghp_, gho_, ghu_, ghs_, ghr_, and github_pat_.",
  "token.openai": "OpenAI keys: sk- and 16 or more token characters.",
  "token.google": "Google API keys: AIza and 30 or more token characters.",
  "token.slack": "Slack tokens: xoxb-, xoxa-, xoxp-, xoxr-, and xoxs-.",
  "token.jwt": "JSON Web Tokens: three dot-separated segments starting with eyJ.",
  "token.stripe": "Stripe keys: sk_live_, sk_test_, rk_live_, and rk_test_.",
  "token.gitlab": "GitLab personal access tokens: glpat-.",
  "token.npm": "npm tokens: npm_ and 20 or more letters or digits.",
  "token.sendgrid": "SendGrid keys: SG. and two token segments.",
  "credential.authorization": "Basic and Bearer values of Authorization and Proxy-Authorization headers.",
  "credential.bearer": "Bearer values anywhere in text.",
  "credential.url-password": "The password in scheme://user:password@ URLs.",
  "credential.webhook-url": "The secret path after /hooks/ in http and https URLs.",
  [PRIVATE_KEY_RULE_ID]: "PEM private key blocks.",
  [SENSITIVE_FIELD_RULE_ID]:
    "Values of fields and assignments whose names end in token, password, secret, apikey, and similar, " +
    "plus your sensitive field names. Turning it off also stops masking .env-style assignments.",
};

const issueText = (issues: readonly RedactionConfigIssue[]) => issues.map((issue) => issue.message).join("; ");

export function withConfig(document: SettingsDocument, change: Partial<NormalizedRedactionConfig>): SettingsDocument {
  return { ...document, config: { ...document.config, ...change } };
}

/** `document` with one built-in rule turned on or off; `disabledRules` keeps catalog order. */
export function withRuleSwitched(document: SettingsDocument, id: string, isOn: boolean): SettingsDocument {
  const next = new Set(document.disabledRules);
  if (isOn) next.delete(id);
  else next.add(id);
  return { ...document, disabledRules: SWITCHABLE_RULE_IDS.filter((ruleId) => next.has(ruleId)) };
}

/** `document` with one personal-information entity turned on or off, in the order of `entities`. */
export function withPiiEntitySwitched(
  document: SettingsDocument,
  entities: readonly string[],
  name: string,
  isOn: boolean,
): SettingsDocument {
  const next = new Set(document.config.piiEntities);
  if (isOn) next.add(name);
  else next.delete(name);
  return withConfig(document, { piiEntities: entities.filter((entity) => next.has(entity)) });
}

/** A sensitive field name for position `index` of `fields`; names compare by letters and digits only. */
export function buildFieldName(
  [name = ""]: readonly string[],
  fields: readonly string[],
  index: number | undefined,
): BuildResult<string> {
  const { issues } = normalizeRedactionConfig({ sensitiveFields: [name] });
  if (issues.length) return { error: issueText(issues) };
  const key = normalizeFieldName(name);
  if (fields.some((field, position) => position !== index && normalizeFieldName(field) === key))
    return { error: `${name} is already in the list.` };
  return { entry: name };
}

/** A custom pattern for position `index` of `rules`; its id gets the `custom.` prefix and must be unique. */
export function buildPattern(
  [rawId = "", pattern = "", flags = ""]: readonly string[],
  rules: readonly RedactionRuleConfig[],
  index: number | undefined,
): BuildResult<RedactionRuleConfig> {
  const id = rawId.startsWith("custom.") ? rawId : `custom.${rawId}`;
  if (rules.some((rule, position) => position !== index && rule.id === id))
    return { error: `${id} already exists; edit it instead.` };
  const { config: checked, issues } = normalizeRedactionConfig({
    rules: [flags ? { id, pattern, flags } : { id, pattern }],
  });
  const rule = checked.rules[0];
  if (issues.length || !rule) return { error: issueText(issues) || "The pattern could not be read." };
  return { entry: rule };
}

/** An exception for position `index` of `exceptions`; the same rule and value pair cannot repeat. */
export function buildException(
  [ruleId = "", value = ""]: readonly string[],
  exceptions: readonly RedactionExceptionConfig[],
  index: number | undefined,
): BuildResult<RedactionExceptionConfig> {
  if (exceptions.some((entry, position) => position !== index && entry.ruleId === ruleId && entry.value === value))
    return { error: "This exception is already in the list." };
  const { config: checked, issues } = normalizeRedactionConfig({ exceptions: [{ ruleId, value }] });
  const exception = checked.exceptions[0];
  if (issues.length || !exception) return { error: issueText(issues) || "The exception could not be read." };
  return { entry: exception };
}

/** Rule ids an exception can name: built-in rules, then the patterns, entities, and exceptions of `config`. */
export function exceptionRuleIds(config: NormalizedRedactionConfig | undefined): string[] {
  const choices = new Set([
    ...SWITCHABLE_RULE_IDS,
    ...(config?.rules.map((rule) => rule.id) ?? []),
    ...(config?.piiEntities.map(piiRuleId) ?? []),
    ...(config?.exceptions.map((exception) => exception.ruleId) ?? []),
  ]);
  return [...choices];
}
