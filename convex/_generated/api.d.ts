/* eslint-disable */
/**
 * Generated `api` utility.
 *
 * THIS CODE IS AUTOMATICALLY GENERATED.
 *
 * To regenerate, run `npx convex dev`.
 * @module
 */

import type * as ai_admin from "../ai/admin.js";
import type * as ai_concentrate from "../ai/concentrate.js";
import type * as ai_gateway from "../ai/gateway.js";
import type * as ai_internal from "../ai/internal.js";
import type * as ai_prompts from "../ai/prompts.js";
import type * as ai_prompts_chunkContext from "../ai/prompts/chunkContext.js";
import type * as ai_prompts_clusterName from "../ai/prompts/clusterName.js";
import type * as ai_prompts_factExtract from "../ai/prompts/factExtract.js";
import type * as ai_prompts_inventorySummary from "../ai/prompts/inventorySummary.js";
import type * as ai_prompts_keywordRelevance from "../ai/prompts/keywordRelevance.js";
import type * as ai_prompts_keywordSeeds from "../ai/prompts/keywordSeeds.js";
import type * as ai_prompts_pdfTranscribe from "../ai/prompts/pdfTranscribe.js";
import type * as ai_prompts_profileSynthesis from "../ai/prompts/profileSynthesis.js";
import type * as ai_prompts_sheetSummary from "../ai/prompts/sheetSummary.js";
import type * as ai_prompts_smokeTest from "../ai/prompts/smokeTest.js";
import type * as ai_prompts_sourceSummary from "../ai/prompts/sourceSummary.js";
import type * as ai_prompts_topicPlan from "../ai/prompts/topicPlan.js";
import type * as ai_prompts_urlClassify from "../ai/prompts/urlClassify.js";
import type * as ai_tasks from "../ai/tasks.js";
import type * as auth from "../auth.js";
import type * as billing_budget from "../billing/budget.js";
import type * as brain_actions from "../brain/actions.js";
import type * as brain_admin from "../brain/admin.js";
import type * as brain_chunking from "../brain/chunking.js";
import type * as brain_cleanup from "../brain/cleanup.js";
import type * as brain_clients_logged from "../brain/clients/logged.js";
import type * as brain_clients_openrouter from "../brain/clients/openrouter.js";
import type * as brain_facts from "../brain/facts.js";
import type * as brain_internal from "../brain/internal.js";
import type * as brain_inventory from "../brain/inventory.js";
import type * as brain_keys from "../brain/keys.js";
import type * as brain_process from "../brain/process.js";
import type * as brain_profile from "../brain/profile.js";
import type * as brain_public from "../brain/public.js";
import type * as brain_reembed from "../brain/reembed.js";
import type * as brain_retrieve from "../brain/retrieve.js";
import type * as brain_rules from "../brain/rules.js";
import type * as brain_start from "../brain/start.js";
import type * as brain_types from "../brain/types.js";
import type * as brain_workflow from "../brain/workflow.js";
import type * as brandKits_public from "../brandKits/public.js";
import type * as brandKits_rules from "../brandKits/rules.js";
import type * as competitors_public from "../competitors/public.js";
import type * as core_authz from "../core/authz.js";
import type * as core_credentials from "../core/credentials.js";
import type * as core_me from "../core/me.js";
import type * as core_orgs from "../core/orgs.js";
import type * as core_settings from "../core/settings.js";
import type * as core_staff from "../core/staff.js";
import type * as core_users from "../core/users.js";
import type * as crons from "../crons.js";
import type * as ingestion_docs_detect from "../ingestion/docs/detect.js";
import type * as ingestion_docs_internal from "../ingestion/docs/internal.js";
import type * as ingestion_docs_parse from "../ingestion/docs/parse.js";
import type * as ingestion_docs_public from "../ingestion/docs/public.js";
import type * as ingestion_docs_workflow from "../ingestion/docs/workflow.js";
import type * as ingestion_web_classify from "../ingestion/web/classify.js";
import type * as ingestion_web_clients_firecrawl from "../ingestion/web/clients/firecrawl.js";
import type * as ingestion_web_diagnose from "../ingestion/web/diagnose.js";
import type * as ingestion_web_discovery from "../ingestion/web/discovery.js";
import type * as ingestion_web_fetch from "../ingestion/web/fetch.js";
import type * as ingestion_web_internal from "../ingestion/web/internal.js";
import type * as ingestion_web_parsers from "../ingestion/web/parsers.js";
import type * as ingestion_web_polite from "../ingestion/web/polite.js";
import type * as ingestion_web_preflight from "../ingestion/web/preflight.js";
import type * as ingestion_web_public from "../ingestion/web/public.js";
import type * as ingestion_web_refresh from "../ingestion/web/refresh.js";
import type * as ingestion_web_router from "../ingestion/web/router.js";
import type * as ingestion_web_stages from "../ingestion/web/stages.js";
import type * as ingestion_web_start from "../ingestion/web/start.js";
import type * as ingestion_web_urls from "../ingestion/web/urls.js";
import type * as ingestion_web_workflow from "../ingestion/web/workflow.js";
import type * as lib_audit from "../lib/audit.js";
import type * as lib_auth from "../lib/auth.js";
import type * as lib_crypto from "../lib/crypto.js";
import type * as lib_errors from "../lib/errors.js";
import type * as lib_functions from "../lib/functions.js";
import type * as lib_ids from "../lib/ids.js";
import type * as lib_node_htmlExtract from "../lib/node/htmlExtract.js";
import type * as lib_node_markdown from "../lib/node/markdown.js";
import type * as lib_node_safeFetch from "../lib/node/safeFetch.js";
import type * as lib_settings from "../lib/settings.js";
import type * as lib_storage from "../lib/storage.js";
import type * as lib_tenancy from "../lib/tenancy.js";
import type * as lib_uploads from "../lib/uploads.js";
import type * as limits from "../limits.js";
import type * as ops_admin from "../ops/admin.js";
import type * as ops_demo from "../ops/demo.js";
import type * as ops_fanout from "../ops/fanout.js";
import type * as ops_runs from "../ops/runs.js";
import type * as ops_slotJobs from "../ops/slotJobs.js";
import type * as ops_spread from "../ops/spread.js";
import type * as ops_stuck from "../ops/stuck.js";
import type * as planning_cards from "../planning/cards.js";
import type * as planning_generate from "../planning/generate.js";
import type * as planning_inputs from "../planning/inputs.js";
import type * as planning_internal from "../planning/internal.js";
import type * as planning_rules from "../planning/rules.js";
import type * as planning_slots from "../planning/slots.js";
import type * as planning_start from "../planning/start.js";
import type * as planning_workflow from "../planning/workflow.js";
import type * as pools from "../pools.js";
import type * as seo_clients_dataforseo from "../seo/clients/dataforseo.js";
import type * as seo_cluster from "../seo/cluster.js";
import type * as seo_clusters from "../seo/clusters.js";
import type * as seo_competitors from "../seo/competitors.js";
import type * as seo_dfs from "../seo/dfs.js";
import type * as seo_expand from "../seo/expand.js";
import type * as seo_filter from "../seo/filter.js";
import type * as seo_internal from "../seo/internal.js";
import type * as seo_public from "../seo/public.js";
import type * as seo_score from "../seo/score.js";
import type * as seo_seeds from "../seo/seeds.js";
import type * as seo_start from "../seo/start.js";
import type * as seo_strength from "../seo/strength.js";
import type * as seo_workflow from "../seo/workflow.js";
import type * as sites_access from "../sites/access.js";
import type * as sites_actions from "../sites/actions.js";
import type * as sites_internal from "../sites/internal.js";
import type * as sites_public from "../sites/public.js";
import type * as sites_rules from "../sites/rules.js";
import type * as sites_staff from "../sites/staff.js";
import type * as sites_urlCheck from "../sites/urlCheck.js";
import type * as workflows from "../workflows.js";

import type {
  ApiFromModules,
  FilterApi,
  FunctionReference,
} from "convex/server";

declare const fullApi: ApiFromModules<{
  "ai/admin": typeof ai_admin;
  "ai/concentrate": typeof ai_concentrate;
  "ai/gateway": typeof ai_gateway;
  "ai/internal": typeof ai_internal;
  "ai/prompts": typeof ai_prompts;
  "ai/prompts/chunkContext": typeof ai_prompts_chunkContext;
  "ai/prompts/clusterName": typeof ai_prompts_clusterName;
  "ai/prompts/factExtract": typeof ai_prompts_factExtract;
  "ai/prompts/inventorySummary": typeof ai_prompts_inventorySummary;
  "ai/prompts/keywordRelevance": typeof ai_prompts_keywordRelevance;
  "ai/prompts/keywordSeeds": typeof ai_prompts_keywordSeeds;
  "ai/prompts/pdfTranscribe": typeof ai_prompts_pdfTranscribe;
  "ai/prompts/profileSynthesis": typeof ai_prompts_profileSynthesis;
  "ai/prompts/sheetSummary": typeof ai_prompts_sheetSummary;
  "ai/prompts/smokeTest": typeof ai_prompts_smokeTest;
  "ai/prompts/sourceSummary": typeof ai_prompts_sourceSummary;
  "ai/prompts/topicPlan": typeof ai_prompts_topicPlan;
  "ai/prompts/urlClassify": typeof ai_prompts_urlClassify;
  "ai/tasks": typeof ai_tasks;
  auth: typeof auth;
  "billing/budget": typeof billing_budget;
  "brain/actions": typeof brain_actions;
  "brain/admin": typeof brain_admin;
  "brain/chunking": typeof brain_chunking;
  "brain/cleanup": typeof brain_cleanup;
  "brain/clients/logged": typeof brain_clients_logged;
  "brain/clients/openrouter": typeof brain_clients_openrouter;
  "brain/facts": typeof brain_facts;
  "brain/internal": typeof brain_internal;
  "brain/inventory": typeof brain_inventory;
  "brain/keys": typeof brain_keys;
  "brain/process": typeof brain_process;
  "brain/profile": typeof brain_profile;
  "brain/public": typeof brain_public;
  "brain/reembed": typeof brain_reembed;
  "brain/retrieve": typeof brain_retrieve;
  "brain/rules": typeof brain_rules;
  "brain/start": typeof brain_start;
  "brain/types": typeof brain_types;
  "brain/workflow": typeof brain_workflow;
  "brandKits/public": typeof brandKits_public;
  "brandKits/rules": typeof brandKits_rules;
  "competitors/public": typeof competitors_public;
  "core/authz": typeof core_authz;
  "core/credentials": typeof core_credentials;
  "core/me": typeof core_me;
  "core/orgs": typeof core_orgs;
  "core/settings": typeof core_settings;
  "core/staff": typeof core_staff;
  "core/users": typeof core_users;
  crons: typeof crons;
  "ingestion/docs/detect": typeof ingestion_docs_detect;
  "ingestion/docs/internal": typeof ingestion_docs_internal;
  "ingestion/docs/parse": typeof ingestion_docs_parse;
  "ingestion/docs/public": typeof ingestion_docs_public;
  "ingestion/docs/workflow": typeof ingestion_docs_workflow;
  "ingestion/web/classify": typeof ingestion_web_classify;
  "ingestion/web/clients/firecrawl": typeof ingestion_web_clients_firecrawl;
  "ingestion/web/diagnose": typeof ingestion_web_diagnose;
  "ingestion/web/discovery": typeof ingestion_web_discovery;
  "ingestion/web/fetch": typeof ingestion_web_fetch;
  "ingestion/web/internal": typeof ingestion_web_internal;
  "ingestion/web/parsers": typeof ingestion_web_parsers;
  "ingestion/web/polite": typeof ingestion_web_polite;
  "ingestion/web/preflight": typeof ingestion_web_preflight;
  "ingestion/web/public": typeof ingestion_web_public;
  "ingestion/web/refresh": typeof ingestion_web_refresh;
  "ingestion/web/router": typeof ingestion_web_router;
  "ingestion/web/stages": typeof ingestion_web_stages;
  "ingestion/web/start": typeof ingestion_web_start;
  "ingestion/web/urls": typeof ingestion_web_urls;
  "ingestion/web/workflow": typeof ingestion_web_workflow;
  "lib/audit": typeof lib_audit;
  "lib/auth": typeof lib_auth;
  "lib/crypto": typeof lib_crypto;
  "lib/errors": typeof lib_errors;
  "lib/functions": typeof lib_functions;
  "lib/ids": typeof lib_ids;
  "lib/node/htmlExtract": typeof lib_node_htmlExtract;
  "lib/node/markdown": typeof lib_node_markdown;
  "lib/node/safeFetch": typeof lib_node_safeFetch;
  "lib/settings": typeof lib_settings;
  "lib/storage": typeof lib_storage;
  "lib/tenancy": typeof lib_tenancy;
  "lib/uploads": typeof lib_uploads;
  limits: typeof limits;
  "ops/admin": typeof ops_admin;
  "ops/demo": typeof ops_demo;
  "ops/fanout": typeof ops_fanout;
  "ops/runs": typeof ops_runs;
  "ops/slotJobs": typeof ops_slotJobs;
  "ops/spread": typeof ops_spread;
  "ops/stuck": typeof ops_stuck;
  "planning/cards": typeof planning_cards;
  "planning/generate": typeof planning_generate;
  "planning/inputs": typeof planning_inputs;
  "planning/internal": typeof planning_internal;
  "planning/rules": typeof planning_rules;
  "planning/slots": typeof planning_slots;
  "planning/start": typeof planning_start;
  "planning/workflow": typeof planning_workflow;
  pools: typeof pools;
  "seo/clients/dataforseo": typeof seo_clients_dataforseo;
  "seo/cluster": typeof seo_cluster;
  "seo/clusters": typeof seo_clusters;
  "seo/competitors": typeof seo_competitors;
  "seo/dfs": typeof seo_dfs;
  "seo/expand": typeof seo_expand;
  "seo/filter": typeof seo_filter;
  "seo/internal": typeof seo_internal;
  "seo/public": typeof seo_public;
  "seo/score": typeof seo_score;
  "seo/seeds": typeof seo_seeds;
  "seo/start": typeof seo_start;
  "seo/strength": typeof seo_strength;
  "seo/workflow": typeof seo_workflow;
  "sites/access": typeof sites_access;
  "sites/actions": typeof sites_actions;
  "sites/internal": typeof sites_internal;
  "sites/public": typeof sites_public;
  "sites/rules": typeof sites_rules;
  "sites/staff": typeof sites_staff;
  "sites/urlCheck": typeof sites_urlCheck;
  workflows: typeof workflows;
}>;

/**
 * A utility for referencing Convex functions in your app's public API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = api.myModule.myFunction;
 * ```
 */
export declare const api: FilterApi<
  typeof fullApi,
  FunctionReference<any, "public">
>;

/**
 * A utility for referencing Convex functions in your app's internal API.
 *
 * Usage:
 * ```js
 * const myFunctionReference = internal.myModule.myFunction;
 * ```
 */
export declare const internal: FilterApi<
  typeof fullApi,
  FunctionReference<any, "internal">
>;

export declare const components: {
  auth: import("@convex-dev/auth/_generated/component.js").ComponentApi<"auth">;
  authEmail: import("@convex-dev/auth/components/email/_generated/component.js").ComponentApi<"authEmail">;
  authPassword: import("@convex-dev/auth/components/password/_generated/component.js").ComponentApi<"authPassword">;
  resend: import("@convex-dev/resend/_generated/component.js").ComponentApi<"resend">;
  workflow: import("@convex-dev/workflow/_generated/component.js").ComponentApi<"workflow">;
  crawlPool: import("@convex-dev/workpool/_generated/component.js").ComponentApi<"crawlPool">;
  firecrawlPool: import("@convex-dev/workpool/_generated/component.js").ComponentApi<"firecrawlPool">;
  llmFastPool: import("@convex-dev/workpool/_generated/component.js").ComponentApi<"llmFastPool">;
  llmWritePool: import("@convex-dev/workpool/_generated/component.js").ComponentApi<"llmWritePool">;
  embedPool: import("@convex-dev/workpool/_generated/component.js").ComponentApi<"embedPool">;
  seoPool: import("@convex-dev/workpool/_generated/component.js").ComponentApi<"seoPool">;
  imagePool: import("@convex-dev/workpool/_generated/component.js").ComponentApi<"imagePool">;
  publishPool: import("@convex-dev/workpool/_generated/component.js").ComponentApi<"publishPool">;
  rateLimiter: import("@convex-dev/rate-limiter/_generated/component.js").ComponentApi<"rateLimiter">;
};
