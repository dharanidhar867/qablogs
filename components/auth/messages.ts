/** User-facing text for Convex Auth `userError` codes. */
export function authErrorMessage(userError: unknown): string {
  const e = (userError ?? {}) as { error?: string; retryAfterMs?: number; minimumLength?: number; maximumLength?: number };
  switch (e.error) {
    case "INVALID_EMAIL":
      return "Enter a valid email address.";
    case "EMAIL_TAKEN":
      return "An account with this email already exists. Sign in instead.";
    case "PASSWORD_TOO_SHORT":
      return `Use at least ${e.minimumLength ?? 8} characters.`;
    case "PASSWORD_TOO_LONG":
      return `Use at most ${e.maximumLength ?? 128} characters.`;
    case "PASSWORD_HAS_SURROUNDING_WHITESPACE":
      return "The password can't start or end with a space.";
    case "PASSWORD_TOO_COMMON":
      return "That password is too common. Choose another.";
    case "INVALID_CREDENTIALS":
    case "USER_NOT_FOUND":
    case "EMAIL_NOT_FOUND":
      return "Email or password is incorrect.";
    case "EMAIL_NOT_VERIFIED":
      return "Verify your email first: open the link we sent you.";
    case "RATE_LIMITED":
      return `Too many attempts. Try again in ${Math.ceil((e.retryAfterMs ?? 60_000) / 1000)} seconds.`;
    case "MISSING_SECRET":
      return "Open the link in the same browser you started from.";
    case "INVALID_CODE":
    case "EXPIRED":
    case "CODE_EXPIRED":
      return "This link is invalid or has expired. Start again to get a new one.";
    default:
      return e.error ? `Something went wrong (${e.error}).` : "Something went wrong. Please try again.";
  }
}
