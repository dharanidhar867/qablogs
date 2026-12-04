import { setupEmailPassword } from "@convex-dev/auth/methods/email-password/server";
import { setupConvexAuth } from "@convex-dev/auth/server";
import { components, internal } from "./_generated/api";
import { env } from "./_generated/server";

/**
 * Convex Auth v2 with email + password (architecture §19.1).
 * Emailed links land on these Next.js pages: /verify-email, /confirm-email-change, /reset-password.
 */
const SITE_URL = env.SITE_URL ?? "http://localhost:3000";
const SENDER = `${env.SENDER_NAME ?? "Blog Engine"} <${env.SENDER_EMAIL ?? "onboarding@resend.dev"}>`;

const auth = setupConvexAuth({ component: components.auth });
export const { signOut, refreshSession, isAuthenticated } = auth;

export const {
  signUpWithEmailPassword,
  completeSignUpWithEmailPassword,
  signInWithEmailPassword,
  changePassword,
  startPasswordRecovery,
  checkPasswordRecovery,
  completePasswordRecovery,
  startChangeEmail,
  completeChangeEmail,
} = setupEmailPassword(auth, {
  component: components.authEmail,
  passwordComponent: components.authPassword,
  emailSender: {
    kind: "resend",
    sendEmail: components.resend.lib.sendEmail,
    apiKey: env.RESEND_API_KEY ?? "",
    from: SENDER,
  },
  urls: {
    signUp: `${SITE_URL}/verify-email`,
    changeEmail: `${SITE_URL}/confirm-email-change`,
    recovery: `${SITE_URL}/reset-password`,
  },
}).attachUserCallbacks({
  createUser: internal.core.users.createUser,
  onSignIn: internal.core.users.onSignIn,
});
