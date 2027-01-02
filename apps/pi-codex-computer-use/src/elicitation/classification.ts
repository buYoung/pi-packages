import type {
    ElicitationParams,
    ElicitationResult,
} from "../connection/connection.js";

/*
 * Replicates Codex's classification of MCP `elicitation/create` requests from the Computer Use
 * runtime: the response shapes and the user-reviewer auto-approval of `js` execution requests
 * (core/src/session/mcp.rs). Approval is by the user only; no automatic reviewer is involved.
 */

export type ElicitationKind =
    | "auto-approve"
    | "tool-approval"
    | "message-only"
    | "form"
    | "url"
    | "browser-auth"
    | "otp"
    | "unsupported";

export type PersistMode = "session" | "always";

export interface DisplayParam {
    name: string;
    displayName: string;
    value: string;
}

export interface FormField {
    id: string;
    label: string;
    prompt: string;
    required: boolean;
    input:
        | {
              kind: "text";
              minLength?: number;
              maxLength?: number;
              format?: string;
          }
        | {
              kind: "number";
              integer: boolean;
              minimum?: number;
              maximum?: number;
          }
        | { kind: "boolean"; defaultValue?: boolean }
        | {
              kind: "enum";
              options: { label: string; value: unknown }[];
              defaultIndex?: number;
          };
}

export interface Classification {
    kind: ElicitationKind;
    message: string;
    connectorId?: string;
    connectorName?: string;
    toolName?: string;
    toolTitle?: string;
    appId?: string;
    riskLevel?: string;
    approvalKind?: string;
    requestType?: string;
    isStrictAutoReview: boolean;
    isSensitiveAction: boolean;
    requiresUserInput: boolean;
    persistModes: PersistMode[];
    displayParams: DisplayParam[];
    fields: FormField[];
    /** Why kinds that pi cannot answer are declined. */
    declineReason?: string;
}

const META_KEYS = {
    approvalKind: "codex_approval_kind",
    requiresUserInput: "codex_requires_user_input",
    requestType: "codex_request_type",
    strictAutoReview: "codex_strict_auto_review",
    sensitiveAction: "codex_sensitive_action",
    persist: "persist",
    connectorId: "connector_id",
    connectorName: "connector_name",
    toolName: "tool_name",
    toolTitle: "tool_title",
    toolParams: "tool_params",
    toolParamsDisplay: "tool_params_display",
    riskLevel: "riskLevel",
} as const;

export const AUTO_APPROVE_RESPONSE: Readonly<ElicitationResult> = Object.freeze(
    {
        action: "accept",
        content: {},
        _meta: { approvals_reviewer: "auto_review" },
    },
);

export const DECLINE_REASONS = {
    url: "pi cannot open URL-based approval requests, so this request was declined.",
    browserAuth:
        "pi has no browser sign-in surface (QR code or screenshot), so this request was declined.",
    otp: "pi has no one-time-code input surface, so this request was declined.",
    unsupported:
        "pi cannot render this request's form, so this request was declined.",
    noUi: "This pi session has no interactive approval surface (print or JSON mode); run pi interactively to approve Computer Use requests.",
} as const;

function asRecord(value: unknown): Record<string, unknown> | undefined {
    return typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

function metaString(
    meta: Record<string, unknown>,
    key: string,
): string | undefined {
    const value = meta[key];
    return typeof value === "string" && value.trim() ? value : undefined;
}

function persistModes(meta: Record<string, unknown>): PersistMode[] {
    const persist = meta[META_KEYS.persist];
    const values = Array.isArray(persist)
        ? persist
        : typeof persist === "string"
          ? [persist]
          : [];
    const modes: PersistMode[] = [];
    if (values.includes("session")) modes.push("session");
    if (values.includes("always")) modes.push("always");
    return modes;
}

function displayParams(meta: Record<string, unknown>): DisplayParam[] {
    const raw = meta[META_KEYS.toolParamsDisplay];
    if (!Array.isArray(raw)) return [];
    const params: DisplayParam[] = [];
    for (const entry of raw) {
        const record = asRecord(entry);
        if (!record) continue;
        const name = typeof record.name === "string" ? record.name : "";
        const displayName =
            typeof record.display_name === "string" &&
            record.display_name.trim()
                ? record.display_name
                : name;
        if (!displayName) continue;
        const value = record.value;
        params.push({
            name,
            displayName,
            value:
                typeof value === "string"
                    ? value
                    : JSON.stringify(value ?? null),
        });
    }
    return params;
}

/** Codex: `requested_schema` null, or an object schema whose `properties` is empty. */
export function isMessageOnlySchema(schema: unknown): boolean {
    if (schema === undefined || schema === null) return true;
    const record = asRecord(schema);
    if (!record) return false;
    if (record.type !== undefined && record.type !== "object") return false;
    const properties = asRecord(record.properties);
    return properties === undefined || Object.keys(properties).length === 0;
}

function parseField(
    id: string,
    schema: Record<string, unknown>,
    required: boolean,
): FormField | undefined {
    const label =
        typeof schema.title === "string" && schema.title ? schema.title : id;
    const prompt =
        typeof schema.description === "string" && schema.description
            ? schema.description
            : label;
    const base = { id, label, prompt, required };
    if (Array.isArray(schema.enum)) {
        const names = Array.isArray(schema.enumNames) ? schema.enumNames : [];
        const options = schema.enum.map((value, index) => ({
            label:
                typeof names[index] === "string"
                    ? (names[index] as string)
                    : String(value),
            value,
        }));
        const defaultIndex = schema.enum.indexOf(schema.default);
        return {
            ...base,
            input: {
                kind: "enum",
                options,
                defaultIndex: defaultIndex >= 0 ? defaultIndex : undefined,
            },
        };
    }
    if (Array.isArray(schema.oneOf)) {
        const options: { label: string; value: unknown }[] = [];
        for (const entry of schema.oneOf) {
            const record = asRecord(entry);
            if (!record || !("const" in record)) return undefined;
            options.push({
                label:
                    typeof record.title === "string"
                        ? record.title
                        : String(record.const),
                value: record.const,
            });
        }
        if (options.length === 0) return undefined;
        return { ...base, input: { kind: "enum", options } };
    }
    switch (schema.type) {
        case "string":
            return {
                ...base,
                input: {
                    kind: "text",
                    minLength:
                        typeof schema.minLength === "number"
                            ? schema.minLength
                            : undefined,
                    maxLength:
                        typeof schema.maxLength === "number"
                            ? schema.maxLength
                            : undefined,
                    format:
                        typeof schema.format === "string"
                            ? schema.format
                            : undefined,
                },
            };
        case "number":
        case "integer":
            return {
                ...base,
                input: {
                    kind: "number",
                    integer: schema.type === "integer",
                    minimum:
                        typeof schema.minimum === "number"
                            ? schema.minimum
                            : undefined,
                    maximum:
                        typeof schema.maximum === "number"
                            ? schema.maximum
                            : undefined,
                },
            };
        case "boolean":
            return {
                ...base,
                input: {
                    kind: "boolean",
                    defaultValue:
                        typeof schema.default === "boolean"
                            ? schema.default
                            : undefined,
                },
            };
        default:
            return undefined;
    }
}

/** Fields of an object schema in declaration order; `undefined` when a property cannot be rendered. */
export function parseFormFields(schema: unknown): FormField[] | undefined {
    const record = asRecord(schema);
    if (!record || (record.type !== undefined && record.type !== "object"))
        return undefined;
    const properties = asRecord(record.properties);
    if (!properties) return undefined;
    const required = new Set(
        Array.isArray(record.required)
            ? record.required.filter(
                  (entry): entry is string => typeof entry === "string",
              )
            : [],
    );
    const fields: FormField[] = [];
    for (const [id, property] of Object.entries(properties)) {
        const propertySchema = asRecord(property);
        if (!propertySchema) return undefined;
        const field = parseField(id, propertySchema, required.has(id));
        if (!field) return undefined;
        fields.push(field);
    }
    return fields.length > 0 ? fields : undefined;
}

/** Classifies a request exactly as Codex decides what to show or auto-answer. */
export function classify(params: ElicitationParams): Classification {
    const meta = asRecord(params._meta) ?? {};
    const approvalKind = metaString(meta, META_KEYS.approvalKind);
    const connectorId = metaString(meta, META_KEYS.connectorId);
    const toolName = metaString(meta, META_KEYS.toolName);
    const toolParams = asRecord(meta[META_KEYS.toolParams]);
    const appId = toolParams ? metaString(toolParams, "app") : undefined;
    const messageOnly = isMessageOnlySchema(params.requestedSchema);
    const base: Omit<Classification, "kind"> = {
        message: typeof params.message === "string" ? params.message : "",
        connectorId,
        connectorName: metaString(meta, META_KEYS.connectorName),
        toolName,
        toolTitle: metaString(meta, META_KEYS.toolTitle),
        appId,
        riskLevel: metaString(meta, META_KEYS.riskLevel),
        approvalKind,
        requestType: metaString(meta, META_KEYS.requestType),
        isStrictAutoReview: meta[META_KEYS.strictAutoReview] === true,
        isSensitiveAction: meta[META_KEYS.sensitiveAction] === true,
        requiresUserInput: meta[META_KEYS.requiresUserInput] === true,
        persistModes: persistModes(meta),
        displayParams:
            approvalKind === "mcp_tool_call" && messageOnly
                ? displayParams(meta)
                : [],
        fields: [],
    };
    if (params.mode === "url")
        return { ...base, kind: "url", declineReason: DECLINE_REASONS.url };
    if (approvalKind === "browser_auth")
        return {
            ...base,
            kind: "browser-auth",
            declineReason: DECLINE_REASONS.browserAuth,
        };
    if (approvalKind === "browser_email_otp")
        return { ...base, kind: "otp", declineReason: DECLINE_REASONS.otp };
    // Auto-approval requires a real empty object form, not an absent or malformed schema.
    const schema = asRecord(params.requestedSchema);
    const properties = asRecord(schema?.properties);
    const hasEmptyForm =
        schema?.type === "object" &&
        properties !== undefined &&
        Object.keys(properties).length === 0;
    // Codex core, user reviewer: a js execution approval from node_repl with an empty form is accepted silently.
    if (
        hasEmptyForm &&
        toolName === "js" &&
        connectorId === "node_repl" &&
        approvalKind === "mcp_tool_call" &&
        !base.isSensitiveAction &&
        !base.requiresUserInput
    )
        return { ...base, kind: "auto-approve" };
    if (messageOnly)
        return {
            ...base,
            kind:
                approvalKind === "mcp_tool_call"
                    ? "tool-approval"
                    : "message-only",
        };
    const fields = parseFormFields(params.requestedSchema);
    if (!fields)
        return {
            ...base,
            kind: "unsupported",
            declineReason: DECLINE_REASONS.unsupported,
        };
    return { ...base, kind: "form", fields };
}

export function declineWithMessage(message: string): ElicitationResult {
    return { action: "decline", _meta: { message } };
}
