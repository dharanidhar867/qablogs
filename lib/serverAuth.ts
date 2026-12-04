import { setupConvexAuthServer } from "@convex-dev/auth/ssr";
import { api } from "@/convex/_generated/api";

/**
 * Convex Auth route handlers (mounted at /auth/signin, /auth/refresh, /auth/signout).
 * `signIn` is an allowlist: only these functions can mint sessions through the proxy.
 */
export const authServer = setupConvexAuthServer({
  convexUrl: process.env.NEXT_PUBLIC_CONVEX_URL!,
  refreshSession: api.auth.refreshSession,
  signOut: api.auth.signOut,
  signIn: [
    api.auth.signInWithEmailPassword,
    api.auth.completeSignUpWithEmailPassword,
    api.auth.completePasswordRecovery,
  ],
  cookieOptions: { secure: process.env.NODE_ENV === "production" },
});
