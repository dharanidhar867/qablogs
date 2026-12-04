import auth from "@convex-dev/auth/convex.config.js";
import authEmail from "@convex-dev/auth/components/email/convex.config.js";
import authPassword from "@convex-dev/auth/components/password/convex.config.js";
import rateLimiter from "@convex-dev/rate-limiter/convex.config.js";
import resend from "@convex-dev/resend/convex.config.js";
import workflow from "@convex-dev/workflow/convex.config.js";
import workpool from "@convex-dev/workpool/convex.config.js";
import { defineApp } from "convex/server";
import { v } from "convex/values";

/**
 * Components and typed environment variables (available as `env` from `_generated/server`).
 * Module env vars that are read with process.env (credentials, bot UA, ...) are listed in
 * docs/GETTING-STARTED.md.
 */
const app = defineApp({
  env: {
    /** Frontend origin the auth emails link to, e.g. http://localhost:3000. */
    SITE_URL: v.optional(v.string()),
    /** Resend API key for verification, password reset and security emails. */
    RESEND_API_KEY: v.optional(v.string()),
    /** Sender address on a domain verified in Resend (onboarding@resend.dev works for testing). */
    SENDER_EMAIL: v.optional(v.string()),
    SENDER_NAME: v.optional(v.string()),
  },
});

// Convex Auth: core sessions + email/password sign-in (emails sent through Resend).
app.use(auth);
app.use(authEmail);
app.use(authPassword);
app.use(resend);

// M02 Orchestration: durable workflows, one workpool per external provider, rate limiters.
// Pool sizes and retry policies live in convex/pools.ts; limits in convex/limits.ts.
app.use(workflow);
app.use(workpool, { name: "crawlPool" });
app.use(workpool, { name: "firecrawlPool" });
app.use(workpool, { name: "llmFastPool" }); // Haiku
app.use(workpool, { name: "llmWritePool" }); // Sonnet / Opus
app.use(workpool, { name: "embedPool" });
app.use(workpool, { name: "seoPool" }); // DataForSEO + GSC
app.use(workpool, { name: "imagePool" });
app.use(workpool, { name: "publishPool" });
app.use(rateLimiter);

export default app;
