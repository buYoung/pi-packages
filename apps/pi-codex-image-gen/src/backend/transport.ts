import { STATUS_CODES } from "node:http";

/**
 * Codex API-provider retry defaults (`ApiRetryConfig` in `model-provider-info/src/lib.rs`):
 * one initial attempt plus `maxRetries` retries, 200 ms base delay, 5xx and transport errors
 * only.
 */
export const RETRY_POLICY = {
    maxRetries: 4,
    baseDelayMs: 200,
    retry429: false,
    retry5xx: true,
    retryTransport: true,
} as const;

type TransportFailure =
    | {
          kind: "http";
          status: number;
          body: string | null;
          retryAfterDeadlineMs: number | null;
      }
    | { kind: "timeout" }
    | { kind: "connection"; message: string }
    | { kind: "network"; message: string }
    | { kind: "retryLimit" };

/** Transport-level failure with Codex's `TransportError` display text as `message`. */
export class TransportError extends Error {
    constructor(readonly failure: TransportFailure) {
        super(formatTransportFailure(failure));
        this.name = "TransportError";
    }
}

/** Rust `Debug` formatting of a `str`. */
function rustDebugString(text: string): string {
    let out = '"';
    for (const char of text) {
        switch (char) {
            case '"':
                out += '\\"';
                break;
            case "\\":
                out += "\\\\";
                break;
            case "\n":
                out += "\\n";
                break;
            case "\r":
                out += "\\r";
                break;
            case "\t":
                out += "\\t";
                break;
            case "\0":
                out += "\\0";
                break;
            default: {
                const code = char.codePointAt(0) ?? 0;
                out +=
                    code < 0x20 || code === 0x7f
                        ? `\\u{${code.toString(16)}}`
                        : char;
            }
        }
    }
    return `${out}"`;
}

/** `TransportError`'s `Display` in Codex `http-client/src/error.rs`. */
function formatTransportFailure(failure: TransportFailure): string {
    switch (failure.kind) {
        case "http": {
            const reason =
                STATUS_CODES[failure.status] ?? "<unknown status code>";
            const body =
                failure.body === null
                    ? "None"
                    : `Some(${rustDebugString(failure.body)})`;
            return `http ${failure.status} ${reason}: ${body}`;
        }
        case "timeout":
            return "timeout";
        case "connection":
            return `connection failed: ${failure.message}`;
        case "network":
            return `network error: ${failure.message}`;
        case "retryLimit":
            return "retry limit reached";
    }
}

const CONNECTION_ERROR_CODES = new Set([
    "ECONNREFUSED",
    "ENOTFOUND",
    "EAI_AGAIN",
    "EAI_FAIL",
    "EHOSTUNREACH",
    "ENETUNREACH",
    "ENETDOWN",
    "EADDRNOTAVAIL",
    "ETIMEDOUT",
    "UND_ERR_CONNECT_TIMEOUT",
    "CERT_HAS_EXPIRED",
    "DEPTH_ZERO_SELF_SIGNED_CERT",
    "SELF_SIGNED_CERT_IN_CHAIN",
    "UNABLE_TO_VERIFY_LEAF_SIGNATURE",
    "UNABLE_TO_GET_ISSUER_CERT_LOCALLY",
    "ERR_TLS_CERT_ALTNAME_INVALID",
]);
const TIMEOUT_ERROR_CODES = new Set([
    "UND_ERR_HEADERS_TIMEOUT",
    "UND_ERR_BODY_TIMEOUT",
]);

/** Mirrors `ReqwestTransport::map_error`: connect errors, then timeouts, then other failures. */
export function classifyFetchError(error: unknown): TransportFailure {
    const cause =
        error instanceof Error && error.cause instanceof Error
            ? error.cause
            : error;
    const code =
        typeof cause === "object" && cause !== null && "code" in cause
            ? String((cause as { code: unknown }).code)
            : "";
    const message = cause instanceof Error ? cause.message : String(cause);
    if (
        CONNECTION_ERROR_CODES.has(code) ||
        code.startsWith("ERR_TLS") ||
        code.startsWith("ERR_SSL")
    ) {
        return { kind: "connection", message };
    }
    if (TIMEOUT_ERROR_CODES.has(code)) {
        return { kind: "timeout" };
    }
    return { kind: "network", message };
}

/** `RetryAfter::from_header`: nonnegative delay seconds or an HTTP date. */
export function retryAfterDeadline(
    header: string | null,
    receivedAtMs: number,
): number | null {
    if (header === null) {
        return null;
    }
    const value = header.trim();
    if (value !== "" && /^[0-9]+$/.test(value)) {
        return receivedAtMs + Number(value) * 1000;
    }
    const date = Date.parse(value);
    if (Number.isNaN(date)) {
        return null;
    }
    return receivedAtMs + Math.max(0, date - receivedAtMs);
}

function shouldRetry(failure: TransportFailure, attempt: number): boolean {
    if (attempt >= RETRY_POLICY.maxRetries) {
        return false;
    }
    switch (failure.kind) {
        case "http":
            return (
                (RETRY_POLICY.retry429 && failure.status === 429) ||
                (RETRY_POLICY.retry5xx &&
                    failure.status >= 500 &&
                    failure.status <= 599)
            );
        case "timeout":
        case "connection":
        case "network":
            return RETRY_POLICY.retryTransport;
        case "retryLimit":
            return false;
    }
}

/** `backoff` in Codex `codex-client/src/retry.rs`: base × 2^(attempt−1) with ±10% jitter. */
function backoffMs(attempt: number, random: () => number): number {
    if (attempt === 0) {
        return RETRY_POLICY.baseDelayMs;
    }
    const raw = RETRY_POLICY.baseDelayMs * 2 ** (attempt - 1);
    const jitter = 0.9 + random() * 0.2;
    return Math.floor(raw * jitter);
}

export function throwIfAborted(signal: AbortSignal | undefined): void {
    if (signal?.aborted) {
        throw signal.reason instanceof Error
            ? signal.reason
            : new DOMException("This operation was aborted", "AbortError");
    }
}

/** Collects at most maxBytes and cancels unread data on overflow, failure, or caller abort. */
export async function readResponseText(
    response: Response,
    maxBytes: number,
    signal: AbortSignal | undefined,
): Promise<{ text: string; exceeded: boolean }> {
    if (response.body === null) {
        throwIfAborted(signal);
        return { text: "", exceeded: false };
    }
    const reader = response.body.getReader();
    const cancel = (): void => {
        void reader.cancel().catch(() => {});
    };
    signal?.addEventListener("abort", cancel, { once: true });
    let complete = false;
    try {
        throwIfAborted(signal);
        const decoder = new TextDecoder();
        let text = "";
        let bytes = 0;
        while (true) {
            const chunk = await reader.read();
            throwIfAborted(signal);
            if (chunk.done) {
                complete = true;
                return { text: text + decoder.decode(), exceeded: false };
            }
            bytes += chunk.value.byteLength;
            if (bytes > maxBytes) {
                return { text: "", exceeded: true };
            }
            text += decoder.decode(chunk.value, { stream: true });
        }
    } finally {
        signal?.removeEventListener("abort", cancel);
        if (!complete) cancel();
        reader.releaseLock();
    }
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
    return new Promise((resolve, reject) => {
        throwIfAborted(signal);
        const timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        function onAbort(): void {
            clearTimeout(timer);
            try {
                throwIfAborted(signal);
            } catch (error) {
                reject(error);
            }
        }
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

/** `run_with_retry` in Codex `codex-client/src/retry.rs`. */
export async function runWithRetry<T>(
    attemptOnce: () => Promise<T>,
    random: () => number,
    signal: AbortSignal | undefined,
): Promise<T> {
    for (let attempt = 0; attempt <= RETRY_POLICY.maxRetries; attempt++) {
        try {
            return await attemptOnce();
        } catch (error) {
            if (
                !(error instanceof TransportError) ||
                !shouldRetry(error.failure, attempt)
            ) {
                throw error;
            }
            const retryAttempt = attempt + 1;
            const retryAfter =
                error.failure.kind === "http"
                    ? error.failure.retryAfterDeadlineMs
                    : null;
            const delayMs =
                retryAfter === null
                    ? backoffMs(retryAttempt, random)
                    : Math.max(0, retryAfter - Date.now());
            await sleep(delayMs, signal);
        }
    }
    throw new TransportError({ kind: "retryLimit" });
}
