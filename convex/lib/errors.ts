import { ConvexError } from "convex/values";

/** Error codes shared by every module (CONVENTIONS §5). Add new codes here, never ad hoc. */
export const ERROR_CODES = [
  "UNAUTHENTICATED",
  "NOT_PROVISIONED",
  "NO_ACTIVE_ORG",
  "NOT_FOUND",
  "FORBIDDEN",
  "INVALID_ARGUMENT",
  "INVALID_TRANSITION",
  "QUOTA_EXCEEDED",
  "BUDGET_EXCEEDED",
  "VENDOR_RATE_LIMIT",
  "VENDOR_ERROR",
  "FETCH_FAILED",
  "FETCH_BLOCKED",
  "FETCH_TOO_LARGE",
  "SSRF_BLOCKED",
  "PARSE_FAILED",
  "MODEL_REFUSAL",
  "VALIDATION_FAILED",
  "CONFIG_MISSING",
  "DECRYPT_FAILED",
  "VENDOR_AUTH",
  "INSUFFICIENT_CREDITS",
  "AI_DISABLED",
] as const;

export type ErrorCode = (typeof ERROR_CODES)[number];

export type AppErrorData = {
  code: ErrorCode;
  message: string;
  retryable: boolean;
  /** Set for rate limits when the vendor says how long to wait. */
  retryAfterMs?: number;
};

/** Create an application error. Throw it: `throw appError("NOT_FOUND", "Site not found")`. */
export function appError(code: ErrorCode, message: string, retryable = false, retryAfterMs?: number) {
  return new ConvexError<AppErrorData>(
    retryAfterMs === undefined ? { code, message, retryable } : { code, message, retryable, retryAfterMs },
  );
}

/** True if `e` is an app error (optionally with the given code). Works on client and server. */
export function isAppError(e: unknown, code?: ErrorCode): e is ConvexError<AppErrorData> {
  if (!(e instanceof ConvexError)) return false;
  const data = e.data as Partial<AppErrorData> | undefined;
  if (!data || typeof data !== "object" || typeof data.code !== "string") return false;
  return code === undefined || data.code === code;
}

/** Whether a workpool should retry after this error. Unknown errors are retried. */
export function isRetryable(e: unknown): boolean {
  if (isAppError(e)) return e.data.retryable;
  return true;
}
