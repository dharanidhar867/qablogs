import { ConvexError } from "convex/values";

/** User-facing message for an error thrown by a Convex function. */
export function errorMessage(e: unknown): string {
  if (e instanceof ConvexError) {
    const data = e.data as { message?: unknown } | string;
    if (typeof data === "string") return data;
    if (data && typeof data.message === "string") return data.message;
  }
  return "Something went wrong. Please try again.";
}
