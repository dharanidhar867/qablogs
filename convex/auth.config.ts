import { convexAuthProvider } from "@convex-dev/auth/server";
import type { AuthConfig } from "convex/server";

// Convex Auth: the deployment signs its own access tokens, so there are no keys to configure.
export default {
  providers: [convexAuthProvider()],
} satisfies AuthConfig;
