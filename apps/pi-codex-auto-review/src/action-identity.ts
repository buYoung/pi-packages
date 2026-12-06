import { resolve } from "node:path";
import { canonicalJson, digest, immutable } from "./canonical-json.js";
import {
    type GuardAction,
    GuardError,
    type PermissionProfile,
} from "./contracts.js";

export function createAction(
    input: Omit<GuardAction, "schemaVersion" | "digest" | "permissionDigest">,
    profile: PermissionProfile,
): GuardAction {
    for (const key of [
        "toolCallId",
        "tool",
        "cwd",
        "sessionId",
        "policyRevision",
    ] as const) {
        if (
            typeof input[key] !== "string" ||
            !input[key] ||
            input[key].includes("\0")
        )
            throw new GuardError("INVALID_ACTION", `Invalid ${key}`);
    }
    if (!["model", "nested", "user-bash", "extension"].includes(input.source))
        throw new GuardError("INVALID_ACTION", "Invalid action source");
    if (
        !input.args ||
        Array.isArray(input.args) ||
        typeof input.args !== "object"
    )
        throw new GuardError("INVALID_ACTION", "Arguments must be an object");
    const fields = JSON.parse(
        canonicalJson({
            ...input,
            cwd: resolve(input.cwd),
            schemaVersion: 1,
            permissionDigest: digest(profile),
        }),
    );
    return immutable({ ...fields, digest: digest(fields) });
}
/** Reusable grants still bind exact inputs/cwd/source/profile, but not a previous logical call id. */
export function ruleDigest(action: GuardAction): string {
    const {
        digest: ignoredDigest,
        toolCallId: ignoredId,
        sessionId: ignoredSession,
        ...fields
    } = action;
    return digest(fields);
}
/** A retry gets a new invocation ID, but cannot change session, semantics or context. */
export function retryIdentity(action: GuardAction, contextId: string): string {
    // A runtime destination belongs to the same semantic command even though its new
    // invocation necessarily has a different origin digest. Destination/port stay bound.
    const { originatingActionDigest: ignoredOrigin, ...networkArgs } =
        action.args;
    const semantic =
        action.args.networkDestination && typeof ignoredOrigin === "string"
            ? { ...action, args: networkArgs }
            : action;
    return digest({
        action: ruleDigest(semantic),
        sessionId: action.sessionId,
        contextId,
    });
}
