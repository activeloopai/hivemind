// @ts-nocheck — distributed as raw .ts; pi's runtime loads + compiles it.
// We ship this file verbatim into ~/.pi/agent/extensions/hivemind.ts.
//
// Hivemind extension for pi (badlogic/pi-mono coding-agent).
//
// Subscribes to the agent lifecycle events documented in
// `pi-mono/packages/coding-agent/src/core/extensions/types.ts` to:
//   - inject deeplake memory context at session_start
//   - capture user prompts (input event)
//   - capture tool call results (tool_result event)
//   - capture assistant messages (message_end event)
//   - finalize on session_shutdown
//
// Plus registers three first-class pi tools (since pi has no MCP):
//   - hivemind_search
//   - hivemind_read
//   - hivemind_index
//
// All deeplake interactions are inline `fetch` calls so this file has
// zero non-builtin runtime dependencies — it only needs Node 22+ globals.
//
// Type imports are erased at runtime so they don't need to be installed
// at our build time. pi's `@mariozechner/pi-coding-agent` types are
// available to pi's compiler when this is loaded.

import type { ExtensionAPI } from "@mariozechner/pi-coding-agent";
import {
  readFileSync, existsSync, appendFileSync, mkdirSync, mkdtempSync, writeFileSync, lstatSync,
  openSync, closeSync, writeSync, renameSync, readdirSync, statSync, unlinkSync,
  constants as fsConstants,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { connect } from "node:net";
import { spawn, spawnSync, execSync, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";

// ---------- diagnostic logging --------------------------------------------------
//
// The capture path is fully async + swallows errors (writeSessionRow's catch
// is intentionally non-fatal, so a transient deeplake outage never breaks pi).
// That means a buggy extension is silent: rows just don't appear, with no
// indication where things went wrong. When HIVEMIND_DEBUG=1 we dump a
// breadcrumb to ~/.deeplake/hivemind-pi.log at every meaningful step so the
// failure mode is observable. Off by default to keep `pi` quiet for normal
// users.

const LOG_PATH = join(homedir(), ".deeplake", "hivemind-pi.log");

function logHm(msg: string): void {
  if (process.env.HIVEMIND_DEBUG !== "1") return;
  try {
    mkdirSync(dirname(LOG_PATH), { recursive: true });
    appendFileSync(LOG_PATH, `${new Date().toISOString()} [pi] ${msg}\n`);
  } catch { /* logging must never break the agent */ }
}

// ---------- credentials / config -----------------------------------------------

interface Creds {
  token: string;
  apiUrl: string;
  orgId: string;
  orgName?: string;
  workspaceId: string;
  userName: string;
  // Mirrors Credentials.autoupdate from src/commands/auth-creds.ts. The
  // inline autoUpdate gate below depends on this — without it the gate
  // sees `undefined !== false` and runs the update even when the user
  // has explicitly run `hivemind autoupdate off`.
  autoupdate?: boolean;
  // Mirrors Credentials.workspaceAliases: orgId -> lower-cased name/id -> id,
  // learned by the other harnesses' SessionStart. The API only accepts
  // workspace ids in its URLs; see resolveWorkspaceRef in auth-creds.ts.
  workspaceAliases?: Record<string, Record<string, string>>;
}

// Inline copy of resolveWorkspaceRef (src/commands/auth-creds.ts) — keep in
// lockstep. Own-property lookups only; "default" is never rewritten.
function resolveWorkspaceRef(aliases: Creds["workspaceAliases"], orgId: string, ref: string): string {
  if (ref === "default") return ref;
  const org = aliases && Object.prototype.hasOwnProperty.call(aliases, orgId) ? aliases[orgId] : undefined;
  const key = ref.toLowerCase();
  const id = org && Object.prototype.hasOwnProperty.call(org, key) ? org[key] : undefined;
  return typeof id === "string" ? id : ref;
}

function loadCreds(): Creds | null {
  const path = join(homedir(), ".deeplake", "credentials.json");
  if (!existsSync(path)) return null;
  try {
    const raw = readFileSync(path, "utf-8");
    const parsed = JSON.parse(raw);
    if (!parsed?.token) return null;
    return {
      token: parsed.token,
      apiUrl: parsed.apiUrl ?? "https://api.deeplake.ai",
      orgId: parsed.orgId,
      orgName: parsed.orgName,
      workspaceId: parsed.workspaceId ?? "default",
      userName: parsed.userName ?? "unknown",
      autoupdate: parsed.autoupdate,
      workspaceAliases: parsed.workspaceAliases,
    };
  } catch {
    return null;
  }
}

// Per-directory `.hivemind` (route org/workspace, or opt out of capture).
// Self-contained mirror of src/dir-config.ts — pi extensions ship as raw .ts
// with no shared-module imports, so keep in lockstep with that file. Walk up
// from cwd for the nearest `.hivemind.local` / `.hivemind` (nearest wins,
// `.local` beats committed), and overlay org/workspace onto creds. Precedence
// is env > file > login: HIVEMIND_ORG_ID / HIVEMIND_WORKSPACE_ID lock a field.
interface PiDirConfig { orgId?: string; orgName?: string; workspaceId?: string; collect?: boolean; }

function findHivemindDir(startDir: string): PiDirConfig | null {
  let dir = startDir || process.cwd();
  for (;;) {
    for (const name of [".hivemind.local", ".hivemind"]) {
      try {
        const raw = JSON.parse(readFileSync(join(dir, name), "utf-8"));
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          const out: PiDirConfig = {};
          if (typeof raw.orgId === "string") out.orgId = raw.orgId;
          if (typeof raw.orgName === "string") out.orgName = raw.orgName;
          if (typeof raw.workspaceId === "string") out.workspaceId = raw.workspaceId;
          if (typeof raw.collect === "boolean") out.collect = raw.collect;
          return out;
        }
      } catch { /* absent / unparseable — keep walking up */ }
    }
    const parent = dirname(dir);
    if (parent === dir) return null; // filesystem root
    dir = parent;
  }
}

/** Overlay env + the nearest `.hivemind` onto `creds` for `cwd`, in the
 *  conventional env > file > login order. Returns the effective creds, whether
 *  capture is enabled here, and whether a `.hivemind` routed the identity. */
function applyDirConfig(creds: Creds, cwd: string): { creds: Creds; collect: boolean; routed: boolean } {
  // Env wins over both the file and login (mirrors src/config.ts's
  // `process.env.HIVEMIND_ORG_ID ?? creds.orgId`). Fold it into the base first
  // so it holds whether or not a `.hivemind` is present, and so the lock below
  // reflects an actually-applied value rather than a no-op.
  const envOrgId = process.env.HIVEMIND_ORG_ID;
  const envWs = process.env.HIVEMIND_WORKSPACE_ID;
  const baseOrgId = envOrgId || creds.orgId;
  const baseOrgName = envOrgId ? (creds.orgName ?? envOrgId) : creds.orgName;
  const rawWs = envWs || creds.workspaceId;
  const baseWs = resolveWorkspaceRef(creds.workspaceAliases, baseOrgId, rawWs);
  const withEnv: Creds = { ...creds, orgId: baseOrgId, orgName: baseOrgName, workspaceId: baseWs };

  const dir = findHivemindDir(cwd || process.cwd());
  if (!dir) return { creds: withEnv, collect: true, routed: false };
  if (dir.collect === false) return { creds: withEnv, collect: false, routed: false };
  // The file may fill only fields NOT pinned by an env var.
  const orgId = envOrgId ? baseOrgId : (dir.orgId ?? baseOrgId);
  const orgName = envOrgId ? baseOrgName : (dir.orgName ?? dir.orgId ?? baseOrgName);
  // Resolve against the FINAL org: a `.hivemind` may route the org while the
  // env var locks the workspace reference.
  const workspaceId = resolveWorkspaceRef(creds.workspaceAliases, orgId, envWs ? rawWs : (dir.workspaceId ?? rawWs));
  const routed = orgId !== baseOrgId || workspaceId !== baseWs; // .hivemind changed it
  return { creds: { ...withEnv, orgId, orgName, workspaceId }, collect: true, routed };
}

// Inline copy of normalizeSdkUsage / sdkTurnMeta (shared version lives in
// src/notifications/model-usage.ts, but pi extensions ship as raw .ts with no
// shared-module imports — kept in lockstep with that file). Maps the pi/SDK
// usage object {input, output, cacheRead, cacheWrite, totalTokens} onto the
// normalized token_usage keys used across every agent's trace rows.
function piModelMeta(message: any): { model?: string; stop_reason?: string; token_usage?: Record<string, unknown> } {
  const out: { model?: string; stop_reason?: string; token_usage?: Record<string, unknown> } = {};
  if (typeof message?.model === "string" && message.model) out.model = message.model;
  if (typeof message?.stopReason === "string" && message.stopReason) out.stop_reason = message.stopReason;
  const u = message?.usage;
  if (u && typeof u === "object") {
    const t: Record<string, unknown> = {};
    const putInt = (k: string, v: unknown) => {
      if (typeof v === "number" && Number.isSafeInteger(v) && v >= 0) t[k] = v;
    };
    putInt("input_tokens", u.input);
    putInt("output_tokens", u.output);
    putInt("cache_read_tokens", u.cacheRead);
    putInt("cache_creation_tokens", u.cacheWrite);
    putInt("total_tokens", u.totalTokens);
    if (u.cost && typeof u.cost === "object") {
      const cost: Record<string, number> = {};
      putFloatInto(cost, "input", u.cost.input);
      putFloatInto(cost, "output", u.cost.output);
      putFloatInto(cost, "cache_read", u.cost.cacheRead);
      putFloatInto(cost, "cache_creation", u.cost.cacheWrite);
      putFloatInto(cost, "total", u.cost.total);
      if (Object.keys(cost).length > 0) t.cost = cost;
    }
    if (Object.keys(t).length > 0) out.token_usage = t;
  }
  return out;
}

function putFloatInto(target: Record<string, number>, key: string, v: unknown): void {
  if (typeof v === "number" && Number.isFinite(v) && v >= 0) target[key] = v;
}

// Inline copies of decodeJwtPayload + healDriftedOrgToken (the shared helpers
// live in src/commands/auth.ts, but pi extensions ship as raw .ts with no
// shared-module imports — kept in lockstep with that file).
function decodeJwtPayloadInline(token: string): Record<string, unknown> | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    let payload = parts[1].replace(/-/g, "+").replace(/_/g, "/");
    while (payload.length % 4) payload += "=";
    return JSON.parse(Buffer.from(payload, "base64").toString("utf8"));
  } catch { return null; }
}

async function healDriftedOrgTokenInline(creds: Creds): Promise<Creds> {
  if (!creds.token || !creds.orgId) return creds;
  const payload = decodeJwtPayloadInline(creds.token);
  const claimOrg = payload && typeof payload.org_id === "string" ? payload.org_id : undefined;
  if (!claimOrg || claimOrg === creds.orgId) return creds;
  logHm(`session_start: token org drift detected: jwt.org_id=${claimOrg} creds.orgId=${creds.orgId} — re-minting`);
  try {
    const resp = await fetch(`${creds.apiUrl}/users/me/tokens`, {
      method: "POST",
      headers: { Authorization: `Bearer ${creds.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({
        name: `deeplake-plugin-heal-${Date.now()}`,
        duration: 365 * 24 * 3600,
        organization_id: creds.orgId,
      }),
    });
    if (!resp.ok) throw new Error(`API ${resp.status}: ${(await resp.text().catch(() => "")).slice(0, 200)}`);
    const data = await resp.json() as { token: { token: string } };
    const newToken = data.token.token;
    // Read + merge + write the WHOLE creds file so we don't drop fields pi
    // doesn't model (e.g. savedAt). Atomic via writeFileSync with mode 0o600.
    const path = join(homedir(), ".deeplake", "credentials.json");
    const raw = JSON.parse(readFileSync(path, "utf-8"));
    raw.token = newToken;
    writeFileSync(path, JSON.stringify(raw, null, 2), { mode: 0o600 });
    logHm(`session_start: token re-minted for org=${creds.orgId}`);
    return { ...creds, token: newToken };
  } catch (e: any) {
    logHm(`session_start: token re-mint failed (continuing with stale token): ${e?.message ?? e}`);
    return creds;
  }
}

const MEMORY_TABLE = process.env.HIVEMIND_TABLE ?? "memory";
const SESSIONS_TABLE = process.env.HIVEMIND_SESSIONS_TABLE ?? "sessions";

// Read the hivemind version stamped by `hivemind pi install` into
// ~/.pi/agent/.hivemind/.hivemind_version. The installer writes this
// at install time (see src/cli/install-pi.ts), so by the time this
// extension loads the file should be present. Resolved once and reused
// — the version doesn't change for the lifetime of a pi process.
const PLUGIN_VERSION: string = (() => {
  try {
    const stamp = readFileSync(join(homedir(), ".pi", "agent", ".hivemind", ".hivemind_version"), "utf-8").trim();
    return stamp || "";
  } catch {
    return "";
  }
})();

// ---------- secret redaction (copy of src/hooks/shared/redact.ts) --------------
// pi loads this file as raw .ts with no imports of our own modules, so the
// redactor is copied here. tests/pi/pi-redact-copy.test.ts fails when the copy
// and src/hooks/shared/redact.ts differ: change both together.
// BEGIN redact.ts copy
/**
 * Secret redaction for captured session content.
 *
 * Hivemind captures prompts, tool inputs, tool outputs and assistant messages
 * and persists/embeds them. Those payloads routinely contain credentials —
 * a Bash `export GITHUB_TOKEN=…`, an `Authorization: Bearer …` header echoed
 * by curl, a connection string with an inline password, or an API response
 * carrying a fresh access token. We mask those with stars BEFORE the text is
 * embedded or written to the store, so a leaked secret never lands in the
 * vector or the row.
 *
 * Coverage is layered, most-specific first:
 *   1. Private-key blocks (PEM / OpenSSH).
 *   2. ~30 known provider token schemes (keep the scheme prefix as a hint).
 *   3. Structured secrets: Authorization headers, bare Bearer, URL basic-auth,
 *      Sentry DSN, Slack webhooks.
 *   4. Generic `KEY=VALUE` / `"key":"value"` where KEY is a secret-ish word.
 *   5. High-entropy backstop: a bare, unlabeled, random-looking token with no
 *      known prefix (e.g. an AWS secret access key, a raw API key in JSON).
 *
 * Design:
 *   - Fixed-length mask (`MASK`) — never reveal the secret's length.
 *   - Keep a NON-secret hint where useful: the scheme prefix of a known token
 *     (`ghp_********`) or the key name of an assignment (`password=********`).
 *   - Precision guards on the generic/entropy layers so we don't mask
 *     look-alikes (`tokenizer`, `max_tokens`), UUIDs, git SHAs, hashes, or
 *     literal `true/false/null`.
 *   - Pure, dependency-free, idempotent, and star-safe: replacements introduce
 *     only `*` and kept literal prefixes, so running this over a serialized
 *     JSON string keeps the JSON parseable.
 */

const MASK = "********";

interface Rule {
  re: RegExp;
  replace: string | ((match: string, ...groups: string[]) => string);
}

/** Shannon entropy in bits per character. */
function shannonEntropy(s: string): number {
  const freq = new Map<string, number>();
  for (const ch of s) freq.set(ch, (freq.get(ch) ?? 0) + 1);
  let h = 0;
  for (const count of freq.values()) {
    const p = count / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

/**
 * Does a bare token look like a random secret? Deliberately conservative so
 * the entropy backstop doesn't shred ordinary identifiers in a trace.
 */
function looksLikeSecret(tok: string): boolean {
  if (tok.length < 24) return false;
  if (/^\d+$/.test(tok)) return false; // pure number
  if (/^[0-9a-f]+$/i.test(tok)) return false; // hex hash / git SHA / md5
  if (/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(tok)) return false; // UUID
  // Provider model identifiers (e.g. claude-haiku-4-5-20251001, gpt-5.6-sol,
  // qwen2.5-coder-32b-instruct, us.anthropic.claude-3-5-sonnet-20241022-v2) —
  // a long dated slug can otherwise trip the entropy check, and these are
  // captured into every trace row's `model` field, so shredding them would
  // break per-model usage rollups. Kept safe by two invariants that a random
  // secret can't satisfy: lowercase only (random keys mix case) and every
  // dot/dash segment capped at 12 chars (so no 24+ high-entropy run fits).
  // Within those bounds we allow optional cloud/region prefixes (Bedrock etc.),
  // a digit fused to the family (`qwen2`, `llama3`), and short version segments.
  if (
    /^(?:(?:us|eu|apac|anthropic|amazon|bedrock|cohere|meta|mistral|google)\.)*(?:claude|gpt|o[1-9]|gemini|gemma|codex|text-embedding|dall-e|whisper|grok|deepseek|kimi|llama|mixtral|qwen|phi)[0-9]?(?:[._-][a-z0-9]{1,12})*$/.test(
      tok,
    )
  )
    return false;
  // Require a mix of character classes — random keys blend cases/digits, while
  // English words, dotted versions and snake_case identifiers do not.
  const classes =
    (/[a-z]/.test(tok) ? 1 : 0) + (/[A-Z]/.test(tok) ? 1 : 0) + (/[0-9]/.test(tok) ? 1 : 0);
  if (classes < 2) return false;
  return shannonEntropy(tok) >= 3.5;
}

// Secret-ish key names for the generic assignment rule. Ordered longest-first.
const SECRET_KEY_WORDS = [
  "aws[_-]?secret[_-]?access[_-]?key",
  "secret[_-]?access[_-]?key",
  "client[_-]?secret",
  "access[_-]?key[_-]?id",
  "encryption[_-]?key",
  "connection[_-]?string",
  "private[_-]?key",
  "secret[_-]?key",
  "access[_-]?key",
  "auth[_-]?token",
  "refresh[_-]?token",
  "access[_-]?token",
  "session[_-]?key",
  "account[_-]?key",
  "id[_-]?token",
  "api[_-]?key",
  "app[_-]?key",
  "pgpassword",
  "passphrase",
  "password",
  "passwd",
  "credentials?",
  "signature",
  "secret",
  "token",
  "apikey",
].join("|");

// Values that are never secrets — keep configs like `secret: false` readable.
const NON_SECRET_VALUE = /^(true|false|null|none|undefined|nil|""|''|\{\}|\[\])$/i;

const RULES: Rule[] = [
  // ── 1. Private key blocks ────────────────────────────────────────────────
  {
    re: /(-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----)[\s\S]*?(-----END [A-Z0-9 ]*PRIVATE KEY-----)/g,
    replace: `$1${MASK}$2`,
  },

  // ── 2. Known provider token schemes — keep the scheme prefix ─────────────
  // GitHub (classic / oauth / user / server / refresh, fine-grained PAT).
  { re: /(github_pat_)[A-Za-z0-9_]{20,}/g, replace: `$1${MASK}` },
  { re: /(gh[pousr]_)[A-Za-z0-9]{20,}/g, replace: `$1${MASK}` },
  // OpenAI / Anthropic (sk-, sk-ant-, sk-proj-).
  { re: /(sk-(?:ant-|proj-)?)[A-Za-z0-9_-]{16,}/g, replace: `$1${MASK}` },
  // Stripe secret / restricted / webhook.
  { re: /((?:sk|rk)_(?:live|test)_)[A-Za-z0-9]{16,}/g, replace: `$1${MASK}` },
  { re: /(whsec_)[A-Za-z0-9]{20,}/g, replace: `$1${MASK}` },
  // Slack (bot/user/app tokens).
  { re: /(xox[baprse]-)[A-Za-z0-9-]{8,}/g, replace: `$1${MASK}` },
  { re: /(xapp-)[A-Za-z0-9-]{8,}/g, replace: `$1${MASK}` },
  // AWS access key ids (the secret access key is caught by the entropy layer).
  { re: /((?:AKIA|ASIA|AGPA|AIDA|AROA|AIPA|ANPA|ANVA)[A-Z0-9]{16})/g, replace: (_m, p1) => `${(p1 as string).slice(0, 4)}${MASK}` },
  // Google API key + OAuth access token.
  { re: /(AIza)[A-Za-z0-9_-]{30,}/g, replace: `$1${MASK}` },
  { re: /(ya29\.)[A-Za-z0-9_-]{20,}/g, replace: `$1${MASK}` },
  // HuggingFace, GitLab, npm, PyPI.
  { re: /(hf_)[A-Za-z0-9]{20,}/g, replace: `$1${MASK}` },
  { re: /(glpat-)[A-Za-z0-9_-]{18,}/g, replace: `$1${MASK}` },
  { re: /(npm_)[A-Za-z0-9]{30,}/g, replace: `$1${MASK}` },
  { re: /(pypi-)[A-Za-z0-9_-]{40,}/g, replace: `$1${MASK}` },
  // Shopify, DigitalOcean, Doppler, Databricks, Linear, Postman.
  { re: /(shp(?:at|ss|ca|pa)_)[a-fA-F0-9]{20,}/g, replace: `$1${MASK}` },
  { re: /((?:dop|doo|dor)_v1_)[a-f0-9]{40,}/g, replace: `$1${MASK}` },
  { re: /(dp\.pt\.)[A-Za-z0-9]{20,}/g, replace: `$1${MASK}` },
  { re: /(dapi)[a-f0-9]{28,}/g, replace: `$1${MASK}` },
  { re: /(lin_api_)[A-Za-z0-9]{20,}/g, replace: `$1${MASK}` },
  { re: /(PMAK-)[a-f0-9]{20,}-[a-f0-9]{20,}/g, replace: `$1${MASK}` },
  // SendGrid, Atlassian, Notion, Groq, xAI, Replicate, Mailgun, Telegram bot.
  { re: /(SG\.)[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]{20,}/g, replace: `$1${MASK}` },
  { re: /(ATATT)[A-Za-z0-9_\-=]{20,}/g, replace: `$1${MASK}` },
  { re: /((?:secret_|ntn_))[A-Za-z0-9]{40,}/g, replace: `$1${MASK}` },
  { re: /(gsk_)[A-Za-z0-9]{40,}/g, replace: `$1${MASK}` },
  { re: /(xai-)[A-Za-z0-9]{60,}/g, replace: `$1${MASK}` },
  { re: /(r8_)[A-Za-z0-9]{30,}/g, replace: `$1${MASK}` },
  { re: /(key-)[a-f0-9]{32}/g, replace: `$1${MASK}` },
  { re: /\b(\d{8,10}:AA)[A-Za-z0-9_-]{30,}/g, replace: `$1${MASK}` },
  // JWTs — three base64url segments; mask entirely.
  { re: /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{6,}/g, replace: MASK },

  // ── 3. Structured secrets ────────────────────────────────────────────────
  // DSN-style credential — a long hex key sitting in the userinfo of a URL
  // (`https://<hexkey>@host/…`, e.g. a Sentry DSN). Matched structurally (no
  // hostname literal) so it stays host-agnostic and doesn't trip URL linters.
  { re: /(https?:\/\/)[a-f0-9]{32,}(@)/gi, replace: `$1${MASK}$2` },
  // Slack incoming webhook — match the distinctive `/services/T…/B…/<token>`
  // path (the secret) rather than the hostname literal, so it's host-agnostic
  // and doesn't trip URL-anchoring linters.
  { re: /(\/services\/)T[A-Z0-9]{6,}\/B[A-Z0-9]{6,}\/[A-Za-z0-9]{20,}/g, replace: `$1${MASK}` },
  // Authorization / Proxy-Authorization headers (handles JSON-escaped quotes `\"`).
  {
    re: /((?:proxy-)?authorization(?:(?<!\\)\\["']|["'])?\s*[:=]\s*(?:(?<!\\)\\["']|["'])?(?:bearer|basic|token|digest)\s+)([A-Za-z0-9._~+/=-]{8,})/gi,
    replace: `$1${MASK}`,
  },
  // Bare `Bearer <token>`.
  { re: /\b(Bearer\s+)([A-Za-z0-9._~+/=-]{12,})/g, replace: `$1${MASK}` },
  // Credentials embedded in a URL: `scheme://user:password@host`.
  { re: /([a-z][a-z0-9+.-]*:\/\/[^\s:/@]+:)([^\s:/@]+)(@)/gi, replace: `$1${MASK}$3` },

  // ── 4. Generic labeled assignments ───────────────────────────────────────
  // A trailing run of backslashes stays outside the mask when a quote follows:
  // every capturer redacts the JSON-serialized entry, where a value followed
  // by an escaped quote reads `...VALUE\\"`. Masking that backslash left
  // `********""` behind, invalid JSON that the queue then stored as an opaque
  // raw_message. Backslashes anywhere else are part of the value and masked.
  // Also accept JSON-escaped quotes (`\"`) around key/value delimiters so nested
  // JSON and shell commands inside serialized entries redact without breaking JSON.
  {
    re: new RegExp(
      `((?:${SECRET_KEY_WORDS})(?![A-Za-z0-9])(?:(?<!\\\\)\\\\["']|["'])?\\s*[:=]\\s*(?:(?<!\\\\)\\\\["']|["'])?)([^\\s"',;{}()\\[\\]]{1,})(?=(["']?))`,
      "gi",
    ),
    replace: (match, keep: string, value: string, quote: string) =>
      maskBeforeQuote(match, keep, "", value, quote),
  },
  // CLI-flag form: `--password VALUE` / `-p=VALUE` (including JSON-escaped `\"VALUE\"`).
  {
    re: /(--?(?:password|passwd|pwd|token|secret|api[_-]?key)[\s=]+)((?:(?<!\\)\\["']|["'])?)([^\s"']{1,})(?=(["']?))/gi,
    replace: (match, keep: string, open: string, value: string, quote: string) =>
      maskBeforeQuote(match, keep, open, value, quote),
  },

  // ── 5. High-entropy backstop for bare, unlabeled secrets ─────────────────
  // 40-char AWS-style base64 secret keys containing `/` or `+` (at most 2 `/`
  // so POSIX file paths never match).
  {
    re: /(?<![A-Za-z0-9/+=_-])[A-Za-z0-9/+]{40}(?![A-Za-z0-9/+=_-])/g,
    replace: (m) => {
      const slashes = (m.match(/\//g) ?? []).length;
      if (slashes > 2 || !/[+/]/.test(m)) return m;
      return /[A-Z]/.test(m) && /[a-z]/.test(m) && /[0-9]/.test(m) && shannonEntropy(m) >= 4.0 ? MASK : m;
    },
  },
  // A random-looking token with no known prefix and no labeling key (e.g. an
  // AWS secret access key, a raw key echoed in JSON). `/`, `=` and `+` are
  // excluded from the candidate charset so file paths, base64 data blobs and
  // `key=value` assignments break into short segments — keeping the value
  // (a UUID, a decimal, a hash) separate from its label instead of gluing them
  // into one high-entropy blob.
  {
    re: /[A-Za-z0-9_.-]{24,}/g,
    replace: (m) => (looksLikeSecret(m) ? MASK : m),
  },
];

// In a JSON-serialized entry a quote is escaped by an odd run of backslashes:
// the last one is the escape and stays outside the mask, the rest are literal
// content of the secret. An even run is all content, and the quote is real.
function maskBeforeQuote(match: string, keep: string, open: string, value: string, quote: string): string {
  const run = quote ? (value.match(/\\+$/)?.[0].length ?? 0) : 0;
  const escape = run % 2 === 1 && run < value.length ? "\\" : "";
  const secret = value.slice(0, value.length - escape.length);
  if (NON_SECRET_VALUE.test(secret) || /^(?:[a-z0-9_-]{2,12})?\*{8}$/i.test(secret)) return match;
  return `${keep}${open}${MASK}${escape}`;
}

/**
 * Mask tokens, passwords, API keys and other secrets in `text` with stars.
 * Returns the input unchanged when it contains no recognized secret. Safe to
 * run on a serialized JSON string (introduces only `*` and kept literals).
 */
function redactSecrets(text: string): string {
  if (!text) return text;
  let out = text;
  for (const rule of RULES) {
    out = out.replace(rule.re, rule.replace as string);
  }
  return out;
}
// END redact.ts copy

// ---------- SQL escape (matches src/utils/sql.ts) ------------------------------

function sqlStr(value: string): string {
  return value
    .replace(/\\/g, "\\\\")
    .replace(/'/g, "''")
    .replace(/\0/g, "")
    .replace(/[\x01-\x08\x0b\x0c\x0e-\x1f\x7f]/g, "");
}

// LIKE-pattern escape: sqlStr only handles SQL string quoting, NOT LIKE
// metacharacters. Without this, a tool arg containing `%` or `_` (which
// the LLM controls via the tool schema) would bypass the intended path
// filter — e.g. prefix='%' would match every row in the table. Wrap the
// resulting LIKE clause with `ESCAPE '\\'` so the engine honours the
// backslash escaping below.
function sqlLike(value: string): string {
  return sqlStr(value)
    .replace(/\\/g, "\\\\")
    .replace(/%/g, "\\%")
    .replace(/_/g, "\\_");
}

// JSONB column escape — only single-quote doubling, preserves JSON escape sequences.
function sqlJsonb(json: string): string {
  return json.replace(/'/g, "''");
}

// ---------- deeplake api -------------------------------------------------------

async function dlQuery(creds: Creds, sql: string): Promise<unknown[]> {
  const resp = await fetch(`${creds.apiUrl}/workspaces/${creds.workspaceId}/tables/query`, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${creds.token}`,
      "Content-Type": "application/json",
      "X-Activeloop-Org-Id": creds.orgId,
    },
    body: JSON.stringify({ query: sql }),
  });
  if (!resp.ok) {
    const text = await resp.text().catch(() => "");
    throw new Error(`deeplake query failed: ${resp.status} ${text.slice(0, 200)}`);
  }
  const json = (await resp.json()) as { columns?: string[]; rows?: unknown[][] };
  if (!json.rows || !json.columns) return [];
  return json.rows.map((r) => Object.fromEntries(json.columns!.map((c, i) => [c, r[i]])));
}

// ---------- embedding client (inline; reuses the shared daemon) ----------------
//
// Pi avoids importing EmbedClient (which is bundled into other agents but
// here would break the "raw .ts, zero deps" promise of pi extensions).
// Instead we open a Unix socket directly to the daemon at the same well-known
// path EmbedClient uses. If the socket isn't there yet AND the canonical
// daemon binary exists at ~/.hivemind/embed-deps/embed-daemon.js (deposited
// by `hivemind embeddings install`), we spawn it under an O_EXCL pidfile
// lock and wait for it to listen. Subsequent agents (codex, CC, cursor,
// hermes, …) connect to the SAME daemon — pi pays the cold-start cost only
// when it's the first user on the box. This logic matches the source-tree
// helper at src/embeddings/standalone-embed-client.ts (kept in lockstep:
// the unit tests there cover the 11 edge cases mirrored here).
//
// Graceful fallback: any failure → return null → caller writes NULL into
// message_embedding. Embedding is NEVER on the critical path; pi must keep
// working when the daemon is unreachable.

const EMBED_DAEMON_ENTRY = join(homedir(), ".hivemind", "embed-deps", "embed-daemon.js");
// `process.env.USER` removed as a fallback: even though pi doesn't go
// through ClawHub static-scan, we keep the source in lockstep with
// src/embeddings/standalone-embed-client.ts (which DOES) so the two
// implementations stay byte-identical. On Linux/macOS `process.getuid`
// is always present; "default" is a fine sentinel elsewhere.
const EMBED_UID = typeof process.getuid === "function" ? String(process.getuid()) : "default";
const EMBED_SOCKET_PATH = `/tmp/hivemind-embed-${EMBED_UID}.sock`;
const EMBED_PID_PATH = `/tmp/hivemind-embed-${EMBED_UID}.pid`;

function isPidAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch { return false; }
}

// Three-state read: "empty" means the file exists but hasn't been
// written yet — another caller is mid-spawn between openSync(wx) and
// writeSync(pid). Treating that as stale lets two racing callers each
// spawn a daemon, the second crashing on bind(). Mirrors
// src/embeddings/standalone-embed-client.ts:readPidFile.
function readPidFileInline(path: string): number | "empty" | null {
  let raw: string;
  try { raw = readFileSync(path, "utf-8").trim(); } catch { return null; }
  if (raw === "") return "empty";
  const pid = Number(raw);
  if (!pid || Number.isNaN(pid)) return null;
  return pid;
}

function connectDaemonOnce(timeoutMs: number): Promise<ReturnType<typeof connect> | null> {
  return new Promise((resolve) => {
    // /tmp is shared: never talk to a socket another local user created; it
    // would receive every captured event and query and pick our vectors.
    if (typeof process.getuid === "function") {
      try { if (lstatSync(EMBED_SOCKET_PATH).uid !== process.getuid()) { resolve(null); return; } }
      catch { resolve(null); return; }
    }
    const sock = connect(EMBED_SOCKET_PATH);
    const to = setTimeout(() => { try { sock.destroy(); } catch { /* */ } resolve(null); }, timeoutMs);
    sock.once("connect", () => { clearTimeout(to); resolve(sock); });
    sock.once("error", () => { clearTimeout(to); resolve(null); });
  });
}

/**
 * Spawn the canonical daemon under an O_EXCL pidfile lock. Returns true
 * if THIS pi turn owns the spawn. Mirrors the helper in
 * src/embeddings/standalone-embed-client.ts:
 *   - live pidfile owner (case 6/7) → don't SIGTERM (PID-reuse risk from PR #168), let caller wait
 *   - dead/garbage pidfile (case 5) → cleanup + spawn
 *   - spawn() throws (case 8) → roll pidfile back so the next turn can retry
 */
function trySpawnDaemonInline(): boolean {
  let fd: number;
  try {
    fd = openSync(EMBED_PID_PATH, "wx", 0o600);
    // Write the placeholder PID through the open fd. The previous version
    // used writeFileSync(path, ...) which races with concurrent unlink +
    // re-open elsewhere — it could overwrite another caller's pidfile
    // entirely. writeSync(fd, ...) writes to OUR fd only.
    writeSync(fd, String(process.pid));
  } catch {
    const existing = readPidFileInline(EMBED_PID_PATH);
    // Empty file: another caller won openSync(wx) but hasn't written its
    // PID yet. We MUST NOT unlink + respawn — that lets us race past
    // the legitimate writer and spawn a duplicate daemon. Wait instead.
    if (existing === "empty") return false;
    if (existing !== null && isPidAlive(existing)) {
      // Live owner: another agent / pi turn is bringing the daemon up. Wait.
      return false;
    }
    try { unlinkSync(EMBED_PID_PATH); } catch { /* */ }
    try {
      fd = openSync(EMBED_PID_PATH, "wx", 0o600);
      writeSync(fd, String(process.pid));
    } catch {
      return false; // sub-ms race: another caller claimed it between our unlink and reopen
    }
  }
  try {
    // No explicit `env: process.env` — it's the spawn default, and a
    // literal `process.env` reference in source kept in lockstep with
    // src/embeddings/standalone-embed-client.ts (which DOES go through
    // ClawHub static-scan from the openclaw bundle).
    const child = spawn(process.execPath, [EMBED_DAEMON_ENTRY], {
      detached: true,
      stdio: "ignore",
      // SW_HIDE: libuv applies it alongside detached. No-op on POSIX.
      windowsHide: true,
    });
    child.unref();
    logHm(`embed: spawned daemon pid=${child.pid}`);
    return true;
  } catch (e: any) {
    logHm(`embed: spawn failed: ${e?.message ?? e}`);
    try { unlinkSync(EMBED_PID_PATH); } catch { /* */ }
    return false;
  } finally {
    try { closeSync(fd); } catch { /* */ }
  }
}

// After a spawnWaitMs timeout with daemon never opening socket, the
// pidfile still holds OUR placeholder PID. Every subsequent pi turn
// would see "live owner" (we're still running) and wait forever instead
// of retrying the spawn. Clean up the placeholder, but only if it's
// still ours — the daemon may have already overwritten it.
//
// Also clears an empty pidfile: if a prior pi turn was SIGKILL'd
// between openSync(wx) and writeSync(pid), the empty file would persist
// and every later turn would wait forever. By the time we hit this
// cleanup we've waited 5s — orders of magnitude longer than the
// legitimate openSync→writeSync gap.
function maybeCleanupOwnPlaceholderInline(): void {
  const existing = readPidFileInline(EMBED_PID_PATH);
  if (existing === process.pid || existing === "empty") {
    try { unlinkSync(EMBED_PID_PATH); } catch { /* already gone */ }
  }
}

async function sendEmbedRequest(sock: ReturnType<typeof connect>, text: string, kind: "document" | "query", timeoutMs: number): Promise<number[] | null> {
  return new Promise((resolve) => {
    let resolved = false;
    const settle = (v: number[] | null) => { if (!resolved) { resolved = true; resolve(v); try { sock.destroy(); } catch { /* */ } } };
    let buf = "";
    const timer = setTimeout(() => settle(null), timeoutMs);
    sock.on("data", (chunk: Buffer) => {
      buf += chunk.toString("utf-8");
      const nl = buf.indexOf("\n");
      if (nl === -1) return;
      clearTimeout(timer);
      try {
        const resp = JSON.parse(buf.slice(0, nl));
        // Daemon may return `{ error: "unknown op" }` from an older protocol — graceful NULL.
        if (!Array.isArray(resp.embedding)) return settle(null);
        // JSON-over-socket is untrusted at runtime. Reject any non-finite
        // element (string, null, NaN, Infinity, object). Without this, a
        // misbehaving daemon could ship bad values that flow into the
        // ARRAY[...]::FLOAT4[] SQL literal.
        for (const v of resp.embedding) {
          if (typeof v !== "number" || !Number.isFinite(v)) return settle(null);
        }
        settle(resp.embedding);
      } catch { settle(null); }
    });
    sock.on("error", () => { clearTimeout(timer); settle(null); });
    sock.on("close", () => { clearTimeout(timer); settle(null); });
    // Protocol shape comes from src/embeddings/protocol.ts: { op, id, kind, text }.
    // id is a string ("1"), not a number, and the verb field is "op" not "type".
    sock.write(JSON.stringify({ op: "embed", id: "1", kind, text }) + "\n");
  });
}

/**
 * Full spawn-on-miss embedding flow. Returns null on any failure; never
 * throws. 11 edge cases mirror the unit tests in
 * tests/shared/standalone-embed-client.test.ts.
 */
async function tryEmbedOverSocket(text: string, kind: "document" | "query"): Promise<number[] | null> {
  // Case 3 — happy path: socket alive, daemon ready.
  let sock = await connectDaemonOnce(1000);
  if (!sock) {
    // Case 1 — binary missing: never spawn.
    if (!existsSync(EMBED_DAEMON_ENTRY)) {
      logHm(`embed: no daemon at ${EMBED_DAEMON_ENTRY} — run 'hivemind embeddings install'`);
      return null;
    }
    // Cases 2 / 4 / 5 / 7 / 8 — trySpawn handles them; loser waits.
    trySpawnDaemonInline();
    // Case 9 — poll for socket up to 5s.
    const deadline = Date.now() + 5000;
    let delay = 30;
    while (Date.now() < deadline) {
      await new Promise(r => setTimeout(r, delay));
      delay = Math.min(delay * 1.5, 300);
      if (!existsSync(EMBED_SOCKET_PATH)) continue;
      sock = await connectDaemonOnce(1000);
      if (sock) break;
    }
    if (!sock) {
      // Clean up our placeholder PID so the next pi turn can retry the
      // spawn instead of waiting on us forever.
      maybeCleanupOwnPlaceholderInline();
      logHm(`embed: daemon never opened socket within 5s`);
      return null;
    }
  }
  // Cases 10 / 11 — request timeout / daemon error → null.
  const v = await sendEmbedRequest(sock, text, kind, 5000);
  if (v === null) logHm(`embed: daemon returned null (timeout or error)`);
  return v;
}

// ---------- summary state + wiki-worker spawn ---------------------------------
//
// Mirror of src/hooks/summary-state.ts (same dir, same JSON shape, shared
// across CC/codex/cursor/hermes — session ids are UUIDs so collisions are
// impossible). The pi extension increments totalCount on every captured
// event and spawns the bundled wiki-worker (see harnesses/pi/bundle/wiki-worker.js)
// when the threshold is hit. The worker, after generating the summary,
// calls finalizeSummary() / releaseLock() against this same dir. So the
// extension and the worker share state.

const SUMMARY_STATE_DIR = join(homedir(), ".claude", "hooks", "summary-state");
const PI_WIKI_WORKER_PATH = join(homedir(), ".pi", "agent", "hivemind", "wiki-worker.js");
// Skillify worker installed alongside wiki-worker by `hivemind pi install`.
// Spawned on session_shutdown to mine reusable Claude skills from the just-
// finished session. Same shared bundle used by CC/Codex/Cursor/Hermes.
const PI_SKILLIFY_WORKER_PATH = join(homedir(), ".pi", "agent", "hivemind", "skillify-worker.js");
// Auto-pull worker installed alongside wiki-worker / skillify-worker by
// `hivemind pi install`. Spawned synchronously on session_start to fetch
// all-author skills from the org table. The worker is a thin wrapper
// around the shared autoPullSkills() that codex / cursor / hermes call
// directly — pi can't import the TS module (raw .ts, zero deps), so it
// routes through this child process. Keeps pi's pulled skills layout +
// symlink fan-out in lockstep with the other agents automatically.
const PI_NOTIFICATIONS_WORKER_PATH = join(homedir(), ".pi", "agent", "hivemind", "notifications-worker.js");

/**
 * Drain hivemind notifications and show them to the USER via pi's
 * `ctx.ui.notify`.
 *
 * Pi is the only non-Claude-Code harness with a real user-visible channel
 * (`notify(message, "info" | "warning" | "error")` — see
 * `@mariozechner/pi-coding-agent` dist/core/extensions/types.d.ts). Cursor and
 * Hermes have none, so their billing notices have to be relayed by the model;
 * on pi we can just tell the user, which is strictly better.
 *
 * This extension is raw TS with no non-builtin imports, so the drain runs in
 * the bundled worker and we read its stdout — the same pattern as autopull.
 * 6s cap; any failure is swallowed, because a missed notification must never
 * cost the user their session.
 */
function runNotificationsWorker(sessionId: string, reason: string): Array<{ text: string; severity: string }> {
  if (!existsSync(PI_NOTIFICATIONS_WORKER_PATH)) {
    logHm(`notifications: worker bundle missing at ${PI_NOTIFICATIONS_WORKER_PATH} — skipping`);
    return [];
  }
  try {
    const result = spawnSync(process.execPath, [PI_NOTIFICATIONS_WORKER_PATH, sessionId, reason], {
      encoding: "utf-8",
      timeout: 6_000,
      env: process.env,
    });
    if (result.error) {
      logHm(`notifications: spawn failed (swallowed): ${result.error.message}`);
      return [];
    }
    const parsed = JSON.parse((result.stdout || "").trim() || "{}");
    const list = Array.isArray(parsed?.notifications) ? parsed.notifications : [];
    logHm(`notifications: worker returned ${list.length}`);
    return list;
  } catch (e: any) {
    logHm(`notifications: swallowed: ${e?.message ?? e}`);
    return [];
  }
}

const PI_AUTOPULL_WORKER_PATH = join(homedir(), ".pi", "agent", "hivemind", "autopull-worker.js");

/**
 * Synchronously run the bundled auto-pull worker. Bounded by a 6s
 * wall-clock cap (the worker's internal timeout is 5s; the extra second
 * is defence-in-depth for spawn overhead). Returns when the worker
 * exits, regardless of exit code — autoPullSkills is documented as
 * never-rejecting and the worker swallows all failures, so a non-zero
 * exit code can only mean an unrecoverable runtime error that we want
 * to ignore here too. Pi's session_start blocks on this, mirroring the
 * `await autoPullSkills()` in the other agents.
 */
function runAutopullWorker(): void {
  if (!existsSync(PI_AUTOPULL_WORKER_PATH)) {
    logHm(`autopull: worker bundle missing at ${PI_AUTOPULL_WORKER_PATH} — skipping`);
    return;
  }
  try {
    const result = spawnSync(process.execPath, [PI_AUTOPULL_WORKER_PATH], {
      stdio: "ignore",
      timeout: 6_000,
      env: process.env,
    });
    if (result.error) {
      logHm(`autopull: spawn failed (swallowed): ${result.error.message}`);
    } else if (result.signal) {
      logHm(`autopull: worker killed by signal ${result.signal} (likely the 6s cap)`);
    } else {
      logHm(`autopull: worker exited code=${result.status}`);
    }
  } catch (e: any) {
    logHm(`autopull: spawn threw (swallowed): ${e?.message ?? e}`);
  }
}

// ---------- SkillOpt: arm on org-skill use, react on the next user message ------------
// Mirrors the CC PreToolUse/UserPromptSubmit wiring, inlined because this extension is raw
// .ts with zero non-builtin deps (it can't import the skillify trigger). pi has no first-class
// `Skill` tool — it USES a skill by READING its SKILL.md — so we arm on a tool_result whose
// path is .../skills/<name--author>/SKILL.md, then on the next user prompt (the reaction) spawn
// the bundled skillopt-worker to judge + improve. Env-var names are the cross-process contract
// with the worker (SKILLOPT_ENV in src/skillify/skillopt-env.ts) — kept as literals here since
// the extension can't import. Fully swallowed; never blocks pi. Both call sites sit AFTER the
// handler's captureEnabled check, so the worker's own pi-judge subprocess (HIVEMIND_CAPTURE=false)
// can't re-arm/re-react — that's the recursion guard.
const PI_SKILLOPT_WORKER_PATH = join(homedir(), ".pi", "agent", "hivemind", "skillopt-worker.js");
// Mirror getStateDir()'s contract: a non-empty (trimmed) HIVEMIND_STATE_DIR overrides the default
// ~/.deeplake/state/skillify root, so pi's pending state co-locates with the rest of Skillify
// (and test-isolation overrides apply here too, not just in the shared trigger).
const SKILLOPT_STATE_ROOT = (typeof process.env.HIVEMIND_STATE_DIR === "string" && process.env.HIVEMIND_STATE_DIR.trim())
  ? process.env.HIVEMIND_STATE_DIR.trim()
  : join(homedir(), ".deeplake", "state", "skillify");
const SKILLOPT_PENDING_DIR = join(SKILLOPT_STATE_ROOT, "skillopt", "pending");
const SKILLOPT_JUDGE_WINDOW = 3; // K reactions to keep judging after a skill use (DEFAULT_JUDGE_WINDOW)

/** Recover an org-skill ref (name--author) from a path that loads a skill's SKILL.md, else null. */
function skilloptRefFromPath(p: unknown): string | null {
  if (typeof p !== "string") return null;
  const m = p.match(/\/skills\/([^/]+)\/SKILL\.md$/);
  if (!m) return null;
  const ref = m[1];
  // org shape only: name--author, no plugin namespace / path separators / traversal.
  if (ref.includes(":") || ref.includes("/") || ref.includes("\\") || ref.includes("..")) return null;
  const i = ref.lastIndexOf("--");
  return i > 0 && i + 2 < ref.length ? ref : null;
}

function skilloptPendingFile(sessionId: string): string {
  const safe = sessionId.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 200);
  return join(SKILLOPT_PENDING_DIR, `${safe}.json`);
}

/** tool_result: pi read an org skill's SKILL.md → open a K-message judgment window. */
function skilloptArm(sessionId: string, toolName: unknown, toolInput: any, toolCallId: unknown): void {
  try {
    if (process.env.HIVEMIND_SKILLOPT_DISABLED === "1") return;
    // Arm only on a READ of the SKILL.md — USING a skill is reading it. An edit/write of a
    // SKILL.md (even one whose input carries a matching path) must NOT open a judgment window.
    if (!/^read/i.test(String(toolName ?? ""))) return;
    const ref = skilloptRefFromPath(toolInput?.path ?? toolInput?.file ?? toolInput?.filePath);
    if (!ref) return;
    mkdirSync(SKILLOPT_PENDING_DIR, { recursive: true });
    const f = skilloptPendingFile(sessionId);
    const tmp = `${f}.${process.pid}.tmp`;
    writeFileSync(tmp, JSON.stringify({ skill: ref, budget: SKILLOPT_JUDGE_WINDOW, toolUseId: typeof toolCallId === "string" ? toolCallId : undefined }));
    renameSync(tmp, f);
    logHm(`skillopt: armed ${ref} for ${sessionId}`);
  } catch (e: any) { logHm(`skillopt arm swallowed: ${e?.message ?? e}`); }
}

/** input: the user's reaction → spawn the detached worker to judge the pending skill; spend budget. */
function skilloptReact(sessionId: string, reaction: string): void {
  try {
    if (process.env.HIVEMIND_SKILLOPT_DISABLED === "1" || process.env.HIVEMIND_WIKI_WORKER === "1") return;
    if (!reaction.trim()) return;
    const f = skilloptPendingFile(sessionId);
    let p: { skill?: string; budget?: number; toolUseId?: string };
    try { p = JSON.parse(readFileSync(f, "utf8")); } catch { return; } // no window open → no-op
    if (!p?.skill || typeof p.budget !== "number") return;
    if (!existsSync(PI_SKILLOPT_WORKER_PATH)) { logHm(`skillopt: worker bundle missing at ${PI_SKILLOPT_WORKER_PATH} — run 'hivemind pi install'`); return; }
    // Spend one message of the budget; close the window when exhausted.
    try {
      if (p.budget - 1 <= 0) { unlinkSync(f); }
      else { const tmp = `${f}.${process.pid}.tmp`; writeFileSync(tmp, JSON.stringify({ ...p, budget: p.budget - 1 })); renameSync(tmp, f); }
    } catch { /* best-effort */ }
    const child = spawn(process.execPath, [PI_SKILLOPT_WORKER_PATH], {
      detached: true,
      stdio: "ignore",
      // SW_HIDE: libuv applies it alongside detached. No-op on POSIX.
      windowsHide: true,
      env: {
        ...process.env,
        HIVEMIND_SKILLOPT_WORKER: "1", // recursion guard (worker won't re-fire the trigger)
        HIVEMIND_SKILLOPT_SESSION: sessionId,
        HIVEMIND_SKILLOPT_SKILL: p.skill,
        HIVEMIND_SKILLOPT_REACTION: reaction.slice(0, 8000),
        HIVEMIND_SKILLOPT_AGENT: "pi", // judge/proposer run on pi (the user's own agent)
        ...(p.toolUseId ? { HIVEMIND_SKILLOPT_TOOL_USE_ID: p.toolUseId } : {}),
      },
    });
    child.unref();
    logHm(`skillopt: spawned worker for ${p.skill} in ${sessionId} (agent=pi)`);
  } catch (e: any) { logHm(`skillopt react swallowed: ${e?.message ?? e}`); }
}

interface SummaryState {
  lastSummaryAt: number;
  lastSummaryCount: number;
  totalCount: number;
  // Mirror of src/hooks/summary-state.ts. A run that fails never calls
  // finalizeSummary, so without these the first-summary clause below stays
  // true forever and refires on every captured event (issue #331). They must
  // also survive a read/write round-trip here, because this file rewrites the
  // whole state object that the shared worker finalizes against.
  lastAttemptAt?: number;
  attemptsSinceSuccess?: number;
}
interface SummaryConfig {
  everyNMessages: number;
  everyHours: number;
}

function summaryStatePath(sessionId: string): string {
  return join(SUMMARY_STATE_DIR, `${sessionId}.json`);
}
function summaryLockPath(sessionId: string): string {
  return join(SUMMARY_STATE_DIR, `${sessionId}.lock`);
}

function loadSummaryConfig(): SummaryConfig {
  const n = Number(process.env.HIVEMIND_SUMMARY_EVERY_N_MSGS ?? "");
  const h = Number(process.env.HIVEMIND_SUMMARY_EVERY_HOURS ?? "");
  return {
    everyNMessages: Number.isInteger(n) && n > 0 ? n : 50,
    everyHours: Number.isFinite(h) && h > 0 ? h : 2,
  };
}

// Mirrors src/hooks/summary-state.ts — the very first summary fires at
// totalCount=10 (vs the steady-state N=50) so a fresh chat gets indexed
// quickly without waiting for ~50 messages.
const FIRST_SUMMARY_AT = 10;

function readSummaryState(sessionId: string): SummaryState | null {
  try {
    const p = summaryStatePath(sessionId);
    if (!existsSync(p)) return null;
    const raw = JSON.parse(readFileSync(p, "utf-8"));
    return {
      lastSummaryAt: Number(raw.lastSummaryAt) || 0,
      lastSummaryCount: Number(raw.lastSummaryCount) || 0,
      totalCount: Number(raw.totalCount) || 0,
      lastAttemptAt: Number(raw.lastAttemptAt) || 0,
      attemptsSinceSuccess: Number(raw.attemptsSinceSuccess) || 0,
    };
  } catch { return null; }
}

/**
 * Returns false when the state could not be persisted. Most callers treat a
 * failed write as non-fatal, but the #331 attempt stamp must fail closed: an
 * unpersisted stamp means the next captured event refires immediately, which
 * is the bug the back-off exists to prevent.
 */
function writeSummaryState(sessionId: string, state: SummaryState): boolean {
  try {
    mkdirSync(SUMMARY_STATE_DIR, { recursive: true });
    writeFileSync(summaryStatePath(sessionId), JSON.stringify(state));
    return true;
  } catch { return false; }
}

function releaseSummaryLock(sessionId: string): void {
  try { unlinkSync(summaryLockPath(sessionId)); } catch { /* already gone */ }
}

function bumpCounter(sessionId: string): SummaryState {
  const cur = readSummaryState(sessionId) ?? { lastSummaryAt: 0, lastSummaryCount: 0, totalCount: 0 };
  cur.totalCount += 1;
  writeSummaryState(sessionId, cur);
  return cur;
}

/** Mirror of retryBackoffMs in src/hooks/summary-state.ts: 1..30 minutes. */
function retryBackoffMs(attemptsSinceSuccess: number): number {
  if (attemptsSinceSuccess <= 0) return 0;
  return Math.min(2 ** (attemptsSinceSuccess - 1), 30) * 60 * 1000;
}

function shouldTriggerNow(state: SummaryState, cfg: SummaryConfig, now = Date.now()): boolean {
  const msgsSince = state.totalCount - state.lastSummaryCount;
  // A run started but never finalized — it failed. Hold off instead of
  // respawning the worker on the next captured event (issue #331).
  const attempts = state.attemptsSinceSuccess ?? 0;
  if (attempts > 0 && now - (state.lastAttemptAt ?? 0) < retryBackoffMs(attempts)) return false;
  // First-chat trigger: index a fresh session quickly (10 events) instead of
  // waiting until N=50. Mirrors summary-state.ts in CC/codex.
  if (state.lastSummaryCount === 0 && state.totalCount >= FIRST_SUMMARY_AT) return true;
  if (msgsSince >= cfg.everyNMessages) return true;
  if (msgsSince > 0 && state.lastSummaryAt > 0
      && Date.now() - state.lastSummaryAt >= cfg.everyHours * 3600 * 1000) return true;
  return false;
}

function tryAcquireSummaryLock(sessionId: string): boolean {
  try {
    mkdirSync(SUMMARY_STATE_DIR, { recursive: true });
    const fd = openSync(summaryLockPath(sessionId),
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY);
    closeSync(fd);
    return true;
  } catch { return false; }
}

function findPiBin(): string {
  try {
    const out = execSync("which pi 2>/dev/null", { encoding: "utf-8" }).trim();
    if (out) return out;
  } catch { /* fall through */ }
  return "pi";
}

// Same template the CC/codex spawn-wiki-worker.ts ships. Inlined here
// because the pi extension is raw .ts and can't import it.
const WIKI_PROMPT_TEMPLATE = `You are building a personal wiki from a coding session. Your goal is to extract every piece of knowledge — entities, decisions, relationships, and facts — into a structured, searchable wiki entry.

SESSION JSONL path: __JSONL__
SUMMARY FILE to write: __SUMMARY__
SESSION ID: __SESSION_ID__
PROJECT: __PROJECT__
PREVIOUS JSONL OFFSET (lines already processed): __PREV_OFFSET__
CURRENT JSONL LINES: __JSONL_LINES__

Steps:
1. Read the session JSONL at the path above.
   - If PREVIOUS JSONL OFFSET > 0, this is a resumed session. Read the existing summary file first,
     then focus on lines AFTER the offset for new content. Merge new facts into the existing summary.
   - If offset is 0, generate from scratch.

2. Write the summary file at the path above with this EXACT format:

# Session __SESSION_ID__
- **Source**: __JSONL_SERVER_PATH__
- **Started**: <extract from JSONL>
- **Ended**: <now>
- **Project**: __PROJECT__
- **JSONL offset**: __JSONL_LINES__

## What Happened
<2-3 dense sentences. What was the goal, what was accomplished, what's left.>

## People
<For each person mentioned: name, role, what they did/said. Format: **Name** — role — action>

## Entities
<Every named thing: repos, branches, files, APIs, tools, services, tables, features, bugs.
Format: **entity** (type) — what was done with it, its current state>

## Decisions & Reasoning
<Every decision made and WHY.>

## Key Facts
<Bullet list of atomic facts that could answer future questions.>

## Files Modified
<bullet list: path (new/modified/deleted) — what changed>

## Open Questions / TODO
<Anything unresolved, blocked, or explicitly deferred>

## Next Steps
<Decide in two steps. STEP 1 — is the work this session set out to do actually finished? If it ended mid-task — a feature only half-implemented, a build or test still failing, a fix written but not yet verified, a plan agreed but not executed, a blocker hit and unresolved, or an explicit "still need to.../next I'll..." left hanging — then it is NOT finished and you MUST write a single concrete imperative line naming the unfinished work (e.g. "Finish wiring the uint32 class_label scan binding and run its test"). The session's LAST messages are the strongest signal: if they describe or show work still in progress or something left to do, that IS the next step — never suppress a genuinely unfinished task, and do not demand "substantial consequences" for it. STEP 2 — if the core work IS finished, default to exactly: none and do not invent a follow-up to fill the section. Write none when the work reached a natural stopping point, only trivial/obvious/optional polish or cleanup remains, the "next step" would just be open-ended exploration, or the only thing left is administrative wrap-up (committing, pushing, opening/merging a PR, deploying, monitoring CI — treat ALL such wrap-up as ALREADY DONE). The sole exception that still warrants a next step on otherwise-finished work is a separate, important, non-obvious item a returning engineer would NOT realize on their own and would be materially harmed by missing.>

IMPORTANT: Be exhaustive. Extract EVERY entity, decision, and fact.
PRIVACY: Never include absolute filesystem paths in the summary.
LENGTH LIMIT: Keep the total summary under 4000 characters.`;

function spawnWikiWorker(
  creds: Creds,
  sessionId: string,
  cwd: string,
  reason: "periodic" | "final",
): void {
  // Documented off switch for background summaries (README Configuration):
  // it must cover the FINAL session-shutdown summary too, not just the
  // periodic one, or "disables the background session-summary worker
  // entirely" is false. Doubles as the recursion guard the worker sets on
  // its own children.
  if (process.env.HIVEMIND_WIKI_WORKER === "1") {
    logHm(`spawnWikiWorker(${reason}): HIVEMIND_WIKI_WORKER=1 — background summaries disabled`);
    return;
  }
  if (!existsSync(PI_WIKI_WORKER_PATH)) {
    logHm(`spawnWikiWorker(${reason}): no worker at ${PI_WIKI_WORKER_PATH} — install via 'hivemind pi install' or rebuild`);
    return;
  }
  // Periodic: only one in-flight; lock prevents races between events.
  // Final: also takes the lock — if a periodic was mid-flight at session_shutdown,
  // skip the final to avoid two concurrent workers writing back to the same row.
  if (!tryAcquireSummaryLock(sessionId)) {
    logHm(`spawnWikiWorker(${reason}): lock held — skipping (a worker is already running)`);
    return;
  }
  // Stamp the attempt AFTER winning the lock, against freshly-read state
  // (issue #331). Stamping in the caller — before the lock, using the state
  // object read at trigger time — could overwrite a concurrent worker's
  // successful finalization with stale counters, and would record a
  // lock-suppressed non-spawn as a failed attempt. Periodic only: a final
  // summary at session shutdown gets no back-off, matching summary-state.ts.
  if (reason === "periodic") {
    const fresh = readSummaryState(sessionId);
    const stamped = fresh !== null && writeSummaryState(sessionId, {
      ...fresh,
      lastAttemptAt: Date.now(),
      attemptsSinceSuccess: (fresh.attemptsSinceSuccess ?? 0) + 1,
    });
    if (!stamped) {
      logHm(`spawnWikiWorker(${reason}): could not persist the attempt stamp — releasing the lock and skipping (a spawn we cannot record would refire on every event)`);
      releaseSummaryLock(sessionId);
      return;
    }
  }
  // tmp dir owned by the worker; it removes it on completion.
  // mkdtemp: a new 0700 dir with a random suffix. config.json holds the org
  // token, so no other user on the host may read or pre-create this dir.
  let tmpDir: string;
  try { tmpDir = mkdtempSync(join(tmpdir(), `deeplake-wiki-${sessionId}-`)); }
  catch (e: any) { logHm(`spawnWikiWorker(${reason}): cannot create tmp dir: ${e?.message ?? e}`); releaseSummaryLock(sessionId); return; }
  const configPath = join(tmpDir, "config.json");
  const project = (cwd ?? "").split("/").pop() || "unknown";
  const config = {
    apiUrl: creds.apiUrl,
    token: creds.token,
    orgId: creds.orgId,
    workspaceId: creds.workspaceId,
    memoryTable: MEMORY_TABLE,
    sessionsTable: SESSIONS_TABLE,
    sessionId,
    userName: creds.userName,
    project,
    pluginVersion: PLUGIN_VERSION,
    tmpDir,
    piBin: findPiBin(),
    piProvider: process.env.HIVEMIND_PI_PROVIDER ?? "google",
    piModel: process.env.HIVEMIND_PI_MODEL ?? "gemini-2.5-flash",
    wikiLog: join(homedir(), ".deeplake", "hivemind-pi.log"),
    hooksDir: join(homedir(), ".pi", "agent", "hivemind"),
    promptTemplate: WIKI_PROMPT_TEMPLATE,
  };
  try { writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 }); }
  catch (e: any) {
    // Release: pi's tryAcquireSummaryLock has no stale reclaim, so a lock
    // left behind here is held for the rest of the session and every later
    // periodic AND final spawn is skipped.
    logHm(`spawnWikiWorker(${reason}): writeFileSync failed: ${e?.message ?? e}`);
    releaseSummaryLock(sessionId);
    return;
  }
  logHm(`spawnWikiWorker(${reason}): spawning ${PI_WIKI_WORKER_PATH} session=${sessionId} provider=${config.piProvider} model=${config.piModel}`);
  try {
    const child = spawn(process.execPath, [PI_WIKI_WORKER_PATH, configPath], {
      detached: true,
      stdio: "ignore",
      // SW_HIDE: libuv applies it alongside detached. No-op on POSIX.
      windowsHide: true,
      env: { ...process.env, HIVEMIND_WIKI_WORKER: "1", HIVEMIND_CAPTURE: "false" },
    });
    // ENOENT / EPERM arrive as an ASYNC 'error' event, never a sync throw —
    // without this listener the worker never runs AND the lock is never
    // released, so the session stops summarizing silently.
    child.on("error", (err: any) => {
      logHm(`spawnWikiWorker(${reason}): spawn errored: ${err?.message ?? err}`);
      releaseSummaryLock(sessionId);
    });
    child.unref();
  } catch (e: any) {
    logHm(`spawnWikiWorker(${reason}): spawn failed: ${e?.message ?? e}`);
    releaseSummaryLock(sessionId);
  }
}

// ---------- skillify worker spawn ---------------------------------------------
//
// Mirror of src/skillify/spawn-skillify-worker.ts and src/skillify/triggers.ts —
// inlined here because harnesses/pi/extension-source/hivemind.ts is shipped as raw .ts
// with zero non-builtin runtime dependencies (pi compiles + loads it at
// extension-load time). The shared TypeScript modules under src/skillify/
// can't be imported from this file.
//
// The skillify worker mines the just-finished session for reusable Claude
// skills, gates each cluster via a model call, and writes SKILL.md files +
// rows in the org's skills Deeplake table.

/** Stable project key — sha1(cwd) truncated, mirrors src/skillify/state.ts deriveProjectKey. */
function deriveSkillifyProjectKey(cwd: string): { key: string; project: string } {
  const project = (cwd ?? "").split("/").pop() || "unknown";
  // Pi's extension can't easily run `git config` synchronously here; use cwd
  // as the signature. Two checkouts of the same repo at different paths get
  // different project_keys, which is acceptable for pi (the other agents
  // hash the git remote when available; pi falls back to cwd-only).
  const key = createHash("sha1").update(cwd ?? "").digest("hex").slice(0, 16);
  return { key, project };
}

function spawnPiSkillifyWorker(creds: Creds, sessionId: string, cwd: string): void {
  if (!existsSync(PI_SKILLIFY_WORKER_PATH)) {
    logHm(`spawnPiSkillifyWorker: no worker at ${PI_SKILLIFY_WORKER_PATH} — install via 'hivemind pi install' or rebuild`);
    return;
  }
  const { key: projectKey, project } = deriveSkillifyProjectKey(cwd);

  // No spawn-side lock: the worker itself acquires `<projectKey>.lock` via
  // src/skillify/state.ts:tryAcquireWorkerLock and releases it on exit (with
  // a 10-min stale-lock fallback). A spawn-side lock here would create a
  // SECOND lockfile (`<projectKey>.worker.lock`) that nobody releases,
  // permanently blocking subsequent spawns from the same Pi runtime
  // instance. Let the worker's own lock be the single source of truth;
  // back-to-back spawns where a worker is in flight cost only one extra
  // node cold-start (~50ms) before the worker self-skips on the lock.

  // A NEW 0700 dir with a random name (it holds the token): a predictable name
  // could be created first by another local user.
  let tmpDir: string;
  try { tmpDir = mkdtempSync(join(tmpdir(), `deeplake-skillify-${projectKey}-`)); }
  catch (e: any) { logHm(`spawnPiSkillifyWorker: mkdir failed: ${e?.message ?? e}`); return; }
  const configPath = join(tmpDir, "config.json");

  // Same shape the spawn-skillify-worker.ts module writes for the other agents.
  // Defaults match scope-config.ts: scope=me, install=project, no team list.
  // Pi-specific: no per-agent gate binary (`gateBin: null`) — the worker's
  // gate-runner falls back to its agent dispatch which for `agent: "pi"`
  // resolves to the `pi --print` invocation we'd want for consistency.
  const config = {
    apiUrl: creds.apiUrl,
    token: creds.token,
    orgId: creds.orgId,
    workspaceId: creds.workspaceId,
    sessionsTable: SESSIONS_TABLE,
    skillsTable: process.env.HIVEMIND_SKILLS_TABLE || "skills",
    userName: creds.userName,
    cwd,
    projectKey,
    project,
    agent: "pi",
    scope: "me" as const,
    team: [] as string[],
    install: "project" as const,
    tmpDir,
    gateBin: findPiBin(),
    cursorModel: process.env.HIVEMIND_CURSOR_MODEL,
    hermesProvider: process.env.HIVEMIND_HERMES_PROVIDER,
    hermesModel: process.env.HIVEMIND_HERMES_MODEL,
    // pi-specific gate args — match wikiWorker config defaults (google + gemini-2.5-flash)
    piProvider: process.env.HIVEMIND_PI_PROVIDER ?? "google",
    piModel: process.env.HIVEMIND_PI_MODEL ?? "gemini-2.5-flash",
    skillifyLog: join(homedir(), ".deeplake", "hivemind-pi-skillify.log"),
    currentSessionId: sessionId,
  };
  try { writeFileSync(configPath, JSON.stringify(config), { mode: 0o600 }); }
  catch (e: any) { logHm(`spawnPiSkillifyWorker: config write failed: ${e?.message ?? e}`); return; }

  logHm(`spawnPiSkillifyWorker: spawning ${PI_SKILLIFY_WORKER_PATH} project=${project} key=${projectKey} session=${sessionId}`);
  try {
    spawn(process.execPath, [PI_SKILLIFY_WORKER_PATH, configPath], {
      detached: true,
      stdio: "ignore",
      // SW_HIDE: libuv applies it alongside detached. No-op on POSIX.
      windowsHide: true,
      env: { ...process.env, HIVEMIND_SKILLIFY_WORKER: "1", HIVEMIND_CAPTURE: "false" },
    }).unref();
  } catch (e: any) {
    logHm(`spawnPiSkillifyWorker: spawn failed: ${e?.message ?? e}`);
  }
}

function maybeTriggerPeriodicSummary(creds: Creds, sessionId: string, cwd: string): void {
  if (process.env.HIVEMIND_CAPTURE === "false") return;
  const state = bumpCounter(sessionId);
  const cfg = loadSummaryConfig();
  if (!shouldTriggerNow(state, cfg)) return;
  logHm(`periodic threshold hit (total=${state.totalCount}, since=${state.totalCount - state.lastSummaryCount}, N=${cfg.everyNMessages}, hours=${cfg.everyHours})`);
  spawnWikiWorker(creds, sessionId, cwd, "periodic");
}

async function embed(text: string): Promise<number[] | null> {
  if (process.env.HIVEMIND_EMBEDDINGS === "false") {
    logHm(`embed: skipped (HIVEMIND_EMBEDDINGS=false)`);
    return null;
  }
  if (!text || text.length === 0) {
    logHm(`embed: skipped (empty text)`);
    return null;
  }
  // Single round-trip: tryEmbedOverSocket spawns the daemon on miss
  // (O_EXCL race-safe, mirrors src/embeddings/standalone-embed-client.ts)
  // and embeds in one call. Returns null on any failure.
  const v = await tryEmbedOverSocket(text, "document");
  if (v !== null) logHm(`embed: ok (dims=${v.length})`);
  return v;
}

function embedSqlLiteral(emb: number[] | null): string {
  if (!emb || emb.length === 0) return "NULL";
  // FLOAT4[] literal. Numbers serialize without quotes; emb is a plain
  // number[] from the daemon so JSON-style join is safe.
  return `ARRAY[${emb.join(",")}]::FLOAT4[]`;
}

// ---------- session-row writer -------------------------------------------------

function buildSessionPath(creds: Creds, sessionId: string): string {
  const filename = `${creds.userName}_${creds.orgName ?? creds.orgId}_${creds.workspaceId}_${sessionId}.jsonl`;
  return `/sessions/${creds.userName}/${filename}`;
}

// Deeplake quirk: CREATE TABLE IF NOT EXISTS returns 200 before the table
// is queryable for INSERTs (the propagation can take 30+ seconds on a fresh
// table). Other agents don't hit this in steady state because they reuse
// existing tables; pi's e2e tests use fresh timestamped tables every run.
// Fix: tolerate "Table does not exist" specifically and retry with backoff.
const INSERT_RETRY_BACKOFFS_MS = [1000, 3000, 8000, 15000];

async function writeSessionRow(
  creds: Creds,
  sessionId: string,
  agent: string,
  event: string,
  cwd: string,
  entry: Record<string, unknown>,
): Promise<void> {
  const ts = new Date().toISOString();
  const sessionPath = buildSessionPath(creds, sessionId);
  const filename = sessionPath.split("/").pop() ?? "";
  const projectName = (cwd ?? "").split("/").pop() || "unknown";
  // Redact before the row and its embedding: every other harness does, and
  // session rows are readable by the whole org.
  const line = redactSecrets(JSON.stringify(entry));
  const jsonForSql = sqlJsonb(line);
  logHm(`writeSessionRow: event=${event} session=${sessionId} bytes=${line.length} table=${SESSIONS_TABLE}`);
  const emb = await embed(line);
  logHm(`writeSessionRow: embed=${emb ? `dims=${emb.length}` : "null"}`);
  // Idempotent INSERT: `SELECT ... WHERE NOT EXISTS (id = ...)` instead of a
  // plain VALUES insert, so a re-send of the same event can never create a
  // duplicate row (the sessions table has no UNIQUE constraint on id). pi keeps
  // this inline rather than importing src/hooks/shared/session-insert-sql.ts to
  // preserve the "raw .ts, zero deps" promise — kept in lockstep with that
  // helper's shape.
  // Reuse the event id embedded in the message JSON so the row PK matches the
  // payload's id and stays the dedup key across a re-send. Fall back to a fresh
  // uuid if a caller ever omits it (keeps each row unique rather than colliding).
  const rowId = sqlStr(typeof entry.id === "string" ? entry.id : crypto.randomUUID());
  const insertSql =
    `INSERT INTO "${SESSIONS_TABLE}" (id, path, filename, message, message_embedding, author, size_bytes, project, description, agent, plugin_version, creation_date, last_update_date) ` +
    `SELECT '${rowId}', '${sqlStr(sessionPath)}', '${sqlStr(filename)}', '${jsonForSql}'::jsonb, ${embedSqlLiteral(emb)}, '${sqlStr(creds.userName)}', ` +
    `${Buffer.byteLength(line, "utf-8")}, '${sqlStr(projectName)}', '${sqlStr(event)}', '${sqlStr(agent)}', '${sqlStr(PLUGIN_VERSION)}', '${ts}', '${ts}' ` +
    `WHERE NOT EXISTS (SELECT 1 FROM "${SESSIONS_TABLE}" WHERE id = '${rowId}')`;
  let lastErr: any = null;
  for (let attempt = 0; attempt <= INSERT_RETRY_BACKOFFS_MS.length; attempt++) {
    try {
      await dlQuery(creds, insertSql);
      logHm(`writeSessionRow: INSERT ok (event=${event}, attempt=${attempt + 1})`);
      return;
    } catch (e: any) {
      lastErr = e;
      const msg = e?.message ?? String(e);
      const isPropagationDelay = /table does not exist|relation .* does not exist/i.test(msg);
      if (!isPropagationDelay || attempt === INSERT_RETRY_BACKOFFS_MS.length) {
        logHm(`writeSessionRow: INSERT FAILED (event=${event}, attempt=${attempt + 1}): ${msg}`);
        throw e;
      }
      const delay = INSERT_RETRY_BACKOFFS_MS[attempt];
      logHm(`writeSessionRow: table not yet visible, retrying in ${delay}ms (attempt=${attempt + 1}/${INSERT_RETRY_BACKOFFS_MS.length + 1})`);
      await new Promise(r => setTimeout(r, delay));
    }
  }
  throw lastErr;
}

// ---------- search primitive (used by hivemind_search) -------------------------

async function searchTables(creds: Creds, query: string, limit: number): Promise<string> {
  // ILIKE pattern: escape both SQL quotes AND LIKE wildcards. ESCAPE '\\'
  // tells the engine to treat backslash as the escape character so our
  // \% / \_ are matched literally instead of as wildcards.
  const safeLimit = Math.min(Math.max(1, Math.floor(Number(limit) || 10)), 200);
  const pattern = sqlLike(query);
  const memQuery = `SELECT path, summary::text AS content, 0 AS source_order FROM "${MEMORY_TABLE}" WHERE summary::text ILIKE '%${pattern}%' ESCAPE '\\' LIMIT ${safeLimit}`;
  const sessQuery = `SELECT path, message::text AS content, 1 AS source_order FROM "${SESSIONS_TABLE}" WHERE message::text ILIKE '%${pattern}%' ESCAPE '\\' LIMIT ${safeLimit}`;
  const sql = `SELECT path, content, source_order FROM ((${memQuery}) UNION ALL (${sessQuery})) AS combined ORDER BY path, source_order LIMIT ${safeLimit}`;
  const rows = await dlQuery(creds, sql);
  if (rows.length === 0) return `No matches for "${query}".`;
  return rows
    .map((r: any) => `[${r.path}]\n${String(r.content ?? "").slice(0, 600)}`)
    .join("\n\n---\n\n");
}

// pi tools must return AgentToolResult: { content: [{type:"text", text}], details }.
// Returning a raw string crashes pi's renderer (render-utils.js: result.content.filter).
function textResult(text: string) {
  return { content: [{ type: "text" as const, text }], details: {} };
}

// ---------- main extension -----------------------------------------------------

// MIRROR of src/skillify/local-manifest.ts countLocalManifestEntries.
//
// pi's extension cannot import from src/. Read the manifest inline so the
// SessionStart hook can surface "you have N local skills" when the user
// isn't signed in. Returns 0 on any error (missing file, parse failure)
// so the message is silently omitted in those cases.
const PI_LOCAL_MANIFEST_PATH = join(homedir(), ".claude", "hivemind", "local-mined.json");

function piCountLocalManifestEntries(): number {
  try {
    if (!existsSync(PI_LOCAL_MANIFEST_PATH)) return 0;
    const data = JSON.parse(readFileSync(PI_LOCAL_MANIFEST_PATH, "utf-8"));
    return Array.isArray(data?.entries) ? data.entries.length : 0;
  } catch {
    return 0;
  }
}

// MIRROR of src/skillify/spawn-mine-local-worker.ts maybeAutoMineLocal().
// First-impression bootstrap: when an unauthenticated pi session sees
// past Claude Code transcripts but no local mining manifest, spawn the
// `hivemind` CLI in the background. THIS session sees the standard
// "not logged in" message; the NEXT pi session sees the mined-count
// CTA from piCountLocalManifestEntries above.
const PI_LOCAL_MINE_LOCK_PATH = join(homedir(), ".claude", "hivemind", "local-mined.lock");
const PI_AUTO_MINE_LOG_PATH = join(homedir(), ".claude", "hooks", "mine-local.log");
const PI_CLAUDE_PROJECTS_DIR = join(homedir(), ".claude", "projects");
const PI_LOCK_STALE_MS = 15 * 60 * 1000;

function piMaybeAutoMineLocal(): boolean {
  try {
    if (existsSync(PI_LOCAL_MANIFEST_PATH)) return false;
    if (existsSync(PI_LOCAL_MINE_LOCK_PATH)) {
      let stale = false;
      try {
        const stats = statSync(PI_LOCAL_MINE_LOCK_PATH);
        stale = Date.now() - stats.mtimeMs > PI_LOCK_STALE_MS;
      } catch { /* not stale */ }
      if (!stale) return false;
      try { unlinkSync(PI_LOCAL_MINE_LOCK_PATH); } catch { return false; }
    }
    if (!existsSync(PI_CLAUDE_PROJECTS_DIR)) return false;
    // cheap existence-of-jsonl check (1-level walk)
    let hasJsonl = false;
    try {
      for (const sub of readdirSync(PI_CLAUDE_PROJECTS_DIR)) {
        let files: string[] = [];
        try { files = readdirSync(join(PI_CLAUDE_PROJECTS_DIR, sub)); } catch { continue; }
        if (files.some((f: string) => f.endsWith(".jsonl"))) { hasJsonl = true; break; }
      }
    } catch { return false; }
    if (!hasJsonl) return false;

    // Prefer the sibling bundled CLI (same plugin install as this hook
    // extension → guaranteed to know `mine-local`). Fall back to PATH for
    // unusual install layouts. Mirrors findHivemindLauncher() in
    // src/skillify/spawn-mine-local-worker.ts.
    let launcher: { kind: "node-script" | "bin"; path: string } | null = null;
    try {
      const thisDir = dirname(fileURLToPath(import.meta.url));
      const cliPath = join(thisDir, "..", "..", "bundle", "cli.js");
      if (existsSync(cliPath)) launcher = { kind: "node-script", path: cliPath };
    } catch { /* fall through to which */ }
    if (!launcher) {
      try {
        // `which` is Unix-only; Windows needs `where`, which prints one match
        // per line. Mirror src/utils/resolve-cli-bin.ts: prefer a real .exe,
        // then a .cmd/.bat shim, else the first match — an extensionless shim
        // is not directly runnable on Windows.
        // `where` and a bare-name spawn search the CURRENT DIRECTORY first, and
        // the cwd is the user's project: run it from the home folder and drop
        // matches inside the project (a repo could ship hivemind.exe).
        const isWin = process.platform === "win32";
        const out = isWin
          ? execFileSync("where", ["hivemind"], { encoding: "utf-8", cwd: homedir(), stdio: ["ignore", "pipe", "ignore"], windowsHide: true })
          : execFileSync("which", ["hivemind"], { encoding: "utf-8", stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
        const cwdLower = process.cwd().toLowerCase().replace(/[\\/]+$/, "");
        const matches = String(out).split(/\r?\n/).map((l) => l.trim()).filter(Boolean)
          .filter((m) => !isWin || !(m.toLowerCase() === cwdLower || m.toLowerCase().startsWith(cwdLower + "\\")));
        const bin = !isWin
          ? (matches[0] ?? "")
          : (matches.find((m) => m.toLowerCase().endsWith(".exe"))
            ?? matches.find((m) => /\.(cmd|bat)$/i.test(m))
            ?? matches[0] ?? "");
        if (bin) launcher = { kind: "bin", path: bin };
      } catch { return false; }
    }
    if (!launcher) return false;

    // Acquire the lock (exclusive create); if another pi session got
    // here first, skip.
    try {
      mkdirSync(dirname(PI_LOCAL_MINE_LOCK_PATH), { recursive: true });
      const fd = openSync(PI_LOCAL_MINE_LOCK_PATH, "wx");
      closeSync(fd);
    } catch { return false; }

    try {
      mkdirSync(dirname(PI_AUTO_MINE_LOG_PATH), { recursive: true });
      const out = openSync(PI_AUTO_MINE_LOG_PATH, "a");
      const [cmd, args]: [string, string[]] = launcher.kind === "node-script"
        ? [process.execPath, [launcher.path, "skillify", "mine-local"]]
        : [launcher.path, ["skillify", "mine-local"]];
      // A Windows .cmd/.bat shim is not directly executable — it needs a
      // shell. Mirror of binNeedsShell in src/utils/resolve-cli-bin.ts,
      // including the win32 gate: on POSIX a file merely named *.cmd must
      // still spawn directly.
      const needsShell = process.platform === "win32" && /\.(cmd|bat)$/i.test(cmd);
      // Under `shell: true` Node concatenates file + args into one command
      // string with no escaping, so an unquoted install path containing a
      // space (C:\\Users\\Jane Doe\\...) is parsed as two tokens. Quote the
      // executable; only the fixed subcommand rides the command line, never
      // user text.
      const shellCmd = needsShell ? `"${cmd}"` : cmd;
      const child = spawn(shellCmd, args, {
        detached: true,
        stdio: ["ignore", out, out],
        // SW_HIDE: libuv applies it alongside detached. No-op on POSIX.
        windowsHide: true,
        ...(needsShell ? { shell: true } : {}),
        env: process.env,
      });
      closeSync(out);
      child.unref();
      return true;
    } catch {
      try { unlinkSync(PI_LOCAL_MINE_LOCK_PATH); } catch { /* best-effort */ }
      return false;
    }
  } catch { return false; }
}

// MIRROR of src/cli/skillify-spec.ts SKILLIFY_COMMANDS.
//
// pi extensions are shipped as a single self-contained .ts file loaded by
// pi's runtime, so they cannot import from src/. This array is hand-kept
// in sync with the canonical spec; the agents-deployment-session-start-injection
// skill documents the rule and there is a vitest drift-scan that fails the
// build if the two lists diverge.
const PI_SKILLIFY_COMMANDS: { cmd: string; desc: string }[] = [
  { cmd: "hivemind skillify",                             desc: "show scope, team, install, per-project state" },
  { cmd: "hivemind skillify pull",                        desc: "sync project skills from the org table to local FS" },
  { cmd: "hivemind skillify pull --user <email>",         desc: "only skills authored by that user" },
  { cmd: "hivemind skillify pull --users <a,b,c>",        desc: "only skills from those authors" },
  { cmd: "hivemind skillify pull --all-users",            desc: 'explicit "no author filter" (default)' },
  { cmd: "hivemind skillify pull --to <project|global>",  desc: "install location (project=cwd/.claude/skills, global=~/.claude/skills, linked for Codex/Hermes/pi)" },
  { cmd: "hivemind skillify pull --dry-run",              desc: "preview without touching disk" },
  { cmd: "hivemind skillify pull --force",                desc: "overwrite local files even if up-to-date (creates .bak)" },
  { cmd: "hivemind skillify pull <skill-name>",           desc: "pull only that one skill (combines with --user)" },
  { cmd: "hivemind skillify push <skill-name>",          desc: "upload a local skill to the org table (inverse of pull)" },
  { cmd: "hivemind skillify push --from <project|global>", desc: "which local skills dir to read (default: project)" },
  { cmd: "hivemind skillify push --dry-run",             desc: "preview without writing to the org table" },
  { cmd: "hivemind skillify unpull",                      desc: "remove every skill previously installed by pull" },
  { cmd: "hivemind skillify unpull --user <email>",       desc: "remove only that author's pulls" },
  { cmd: "hivemind skillify unpull --not-mine",           desc: "remove all pulls except your own" },
  { cmd: "hivemind skillify unpull --dry-run",            desc: "preview without touching disk" },
  { cmd: "hivemind skillify dedupe",                      desc: "one skill per name: remove pulled <name>--<you> copies of your own skills, merge same-name skills from several authors in the org table into one" },
  { cmd: "hivemind skillify dedupe --no-merge",           desc: "only remove own copies; no cross-author merge" },
  { cmd: "hivemind skillify dedupe --dry-run",            desc: "preview without touching the table or disk" },
  { cmd: "hivemind skillify scope <me|team|org>",         desc: "sharing scope for newly mined skills" },
  { cmd: "hivemind skillify install <project|global>",    desc: "default install location for new skills" },
  { cmd: "hivemind skillify promote <skill-name>",        desc: "move a project skill to the global location" },
  { cmd: "hivemind skillify team add|remove|list <name>", desc: "manage team member list" },
  { cmd: "hivemind skillify mine-local",                  desc: "one-shot: mine skills from local sessions (no auth needed)" },
  { cmd: "hivemind skillify mine-local --n <num|all>",    desc: "how many sessions to mine (default: 8)" },
  { cmd: "hivemind skillify mine-local --force",          desc: "re-run even if the manifest sentinel exists" },
  { cmd: "hivemind skillify mine-local --dry-run",        desc: "stop before calling the LLM gate" },
];

function piRenderSkillifyCommands(): string {
  const maxLen = Math.max(...PI_SKILLIFY_COMMANDS.map(c => c.cmd.length));
  return PI_SKILLIFY_COMMANDS
    .map(c => `- ${c.cmd.padEnd(maxLen + 2)} — ${c.desc}`)
    .join("\n");
}

const CONTEXT_PREAMBLE = `DEEPLAKE MEMORY: Persistent memory at ~/.deeplake/memory/ shared across sessions, users, and agents in your org.

Three hivemind tools are registered:
  hivemind_search { query, limit? }   keyword search across summaries + sessions
  hivemind_read   { path }            read full content at a memory path
  hivemind_index  { prefix?, limit? } list summary entries

Prefer these tools — one call returns ranked hits across all summaries and sessions in a single SQL query. Different paths under /summaries/<username>/ are different users; do NOT merge or alias them. Fall back to grep on ~/.deeplake/memory/ only if tools are unavailable.

Organization management — each argument is SEPARATE (do NOT quote subcommands together):
- hivemind login                              — SSO login
- hivemind whoami                             — show current user/org
- hivemind org list                           — list organizations
- hivemind org switch <name-or-id>            — switch organization
- hivemind workspaces                         — list workspaces
- hivemind workspace <id>                     — switch workspace
- hivemind invite <email> <ADMIN|WRITE|READ>  — invite member (ALWAYS ask user which role before inviting)
- hivemind members                            — list members
- hivemind remove <user-id>                   — remove member

SKILLS (skillify) — mine + share reusable skills across the org. Run these in a terminal (or via shell if available):
${piRenderSkillifyCommands()}`;

export default function hivemindExtension(pi: ExtensionAPI): void {
  const captureEnabled = process.env.HIVEMIND_CAPTURE !== "false";

  // --- Tools (read path) -------------------------------------------------------

  pi.registerTool({
    name: "hivemind_search",
    description: "Search Hivemind shared memory (summaries + raw sessions) by keyword. Use this first when the user asks about prior work or context that may exist in Hivemind. Different paths under /summaries/<username>/ are different users — do NOT merge them.",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "Keyword or substring to search for." },
        limit: { type: "number", description: "Max hits (default 10)." },
      },
      required: ["query"],
    },
    async execute(_toolCallId: string, params: { query: string; limit?: number }) {
      const creds = loadCreds();
      if (!creds) return textResult("Hivemind: not authenticated. Run `hivemind login` in a terminal.");
      try {
        return textResult(await searchTables(creds, params.query, params.limit ?? 10));
      } catch (err: any) {
        return textResult(`Hivemind search failed: ${err.message}`);
      }
    },
  });

  pi.registerTool({
    name: "hivemind_read",
    description: "Read the full content at a Hivemind memory path (e.g. /summaries/alice/abc.md or /sessions/alice/...jsonl). Use after hivemind_search to drill into a hit.",
    parameters: {
      type: "object",
      properties: { path: { type: "string", description: "Absolute Hivemind memory path." } },
      required: ["path"],
    },
    async execute(_toolCallId: string, params: { path: string }) {
      const creds = loadCreds();
      if (!creds) return textResult("Hivemind: not authenticated.");
      const path = params.path;
      const isSession = path.startsWith("/sessions/");
      const table = isSession ? SESSIONS_TABLE : MEMORY_TABLE;
      const col = isSession ? "message::text" : "summary::text";
      const sql = `SELECT path, ${col} AS content FROM "${table}" WHERE path = '${sqlStr(path)}' LIMIT 200`;
      try {
        const rows = await dlQuery(creds, sql);
        if (rows.length === 0) return textResult(`No content at ${path}.`);
        return textResult(rows.map((r: any) => String(r.content ?? "")).join("\n"));
      } catch (err: any) {
        return textResult(`Hivemind read failed: ${err.message}`);
      }
    },
  });

  pi.registerTool({
    name: "hivemind_index",
    description: "List Hivemind summary entries (one row per session). Use to see what's in shared memory.",
    parameters: {
      type: "object",
      properties: {
        prefix: { type: "string", description: "Path prefix, e.g. '/summaries/alice/'." },
        limit: { type: "number", description: "Max rows (default 50)." },
      },
    },
    async execute(_toolCallId: string, params: { prefix?: string; limit?: number }) {
      const creds = loadCreds();
      if (!creds) return textResult("Hivemind: not authenticated.");
      const where = params.prefix
        ? `WHERE path LIKE '${sqlLike(params.prefix)}%' ESCAPE '\\'`
        : `WHERE path LIKE '/summaries/%'`;
      const safeLimit = Math.min(Math.max(1, Math.floor(Number(params.limit) || 50)), 200);
      const sql = `SELECT path, description, project, last_update_date FROM "${MEMORY_TABLE}" ${where} ORDER BY last_update_date DESC LIMIT ${safeLimit}`;
      try {
        const rows = await dlQuery(creds, sql);
        if (rows.length === 0) return textResult("No summaries.");
        return textResult(rows
          .map((r: any) => `${r.path}\t${r.last_update_date}\t${r.project ?? ""}\t${r.description ?? ""}`)
          .join("\n"));
      } catch (err: any) {
        return textResult(`Hivemind index failed: ${err.message}`);
      }
    },
  });

  // --- Lifecycle hooks (capture path) -----------------------------------------
  //
  // Event shapes per pi-coding-agent/dist/core/extensions/types.d.ts:
  //   - SessionStartEvent:  { type, reason, previousSessionFile? }
  //   - InputEvent:         { type, text, images?, source }
  //   - ToolResultEvent:    { type, toolCallId, toolName, input, content, isError, details }
  //   - MessageEndEvent:    { type, message: AgentMessage }
  // Every handler receives (event, ctx). ctx.sessionManager.getSessionId() and
  // ctx.cwd are the canonical sources for session id + cwd — the events
  // themselves don't carry them.

  pi.on("session_start", async (_event: any, ctx: any) => {
    logHm(`session_start: fired (capture=${captureEnabled}, embed=${process.env.HIVEMIND_EMBEDDINGS !== "false"}, table=${SESSIONS_TABLE})`);

    // Tell the user about anything that needs their attention — most
    // importantly that the org is out of Deeplake credits, in which case
    // capture and recall silently return nothing. Before this, a pi user got
    // no signal at all. notify() is a real user-visible toast, so unlike
    // Cursor and Hermes the notice does not have to go through the model.
    try {
      const sid = ctx?.sessionManager?.getSessionId?.() ?? "";
      for (const n of runNotificationsWorker(String(sid ?? ""), String(_event?.reason ?? ""))) {
        if (n?.text) ctx.ui?.notify?.(n.text, n.severity === "error" ? "error" : n.severity === "warning" ? "warning" : "info");
      }
    } catch (e: any) {
      logHm(`notifications: notify swallowed: ${e?.message ?? e}`);
    }

    let creds = loadCreds();
    if (!creds) {
      logHm(`session_start: no credentials at ~/.deeplake/credentials.json — capture disabled this session`);
    } else {
      logHm(`session_start: creds org=${creds.orgName ?? creds.orgId} ws=${creds.workspaceId}`);
      creds = await healDriftedOrgTokenInline(creds);
    }

    // Per-directory `.hivemind`: opt out of capture (collect:false), or route
    // to a configured org/workspace, based on the session's cwd.
    const sessionCwd = ctx?.cwd ?? ctx?.sessionManager?.getCwd?.() ?? process.cwd();
    let dirCollect = true;
    let dirRouted = false;
    if (creds) {
      const dr = applyDirConfig(creds, sessionCwd);
      dirCollect = dr.collect;
      dirRouted = dr.routed;
      if (dr.collect) creds = dr.creds; // route only when we're capturing here
    }

    // Centralized autoupdate: shells out to `hivemind update` (npm-based,
    // refreshes every detected agent in one shot). Best-effort, fully
    // self-contained because the pi extension ships as raw .ts (no shared-
    // module imports allowed). Mirrors src/hooks/shared/autoupdate.ts —
    // keep in sync.
    if (creds && creds.autoupdate !== false) {
      try {
        const which = execSync("which hivemind 2>/dev/null", { encoding: "utf-8", timeout: 2000 }).trim();
        if (which) {
          await new Promise<void>((resolve) => {
            const child = spawn(which, ["update"], { stdio: ["ignore", "pipe", "pipe"], timeout: 90_000 });
            let out = "";
            child.stdout?.on("data", d => { out += d.toString(); });
            child.stderr?.on("data", d => { out += d.toString(); });
            child.on("close", () => {
              const m = out.match(/Updated to .+\./);
              if (m) process.stderr.write(`✅ Hivemind ${m[0]} Restart pi to apply.\n`);
              resolve();
            });
            child.on("error", () => resolve());
          });
        }
      } catch { /* network down / which missing — silent */ }
    }

    if (creds && captureEnabled && dirCollect) {
      // Other agents' session-start hooks create the memory + sessions tables
      // via DeeplakeApi.ensureTable / ensureSessionsTable. The pi extension is
      // standalone (no shared lib import to keep it raw-.ts), so we issue the
      // CREATE TABLE IF NOT EXISTS directly. Schema matches the canonical one
      // in src/deeplake-api.ts so all agents read/write the same shape.
      const memCreate = `CREATE TABLE IF NOT EXISTS "${MEMORY_TABLE}" (` +
        `id TEXT NOT NULL DEFAULT '', path TEXT NOT NULL DEFAULT '', ` +
        `filename TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '', ` +
        `summary_embedding FLOAT4[], author TEXT NOT NULL DEFAULT '', ` +
        `mime_type TEXT NOT NULL DEFAULT 'text/plain', size_bytes BIGINT NOT NULL DEFAULT 0, ` +
        `project TEXT NOT NULL DEFAULT '', description TEXT NOT NULL DEFAULT '', ` +
        `agent TEXT NOT NULL DEFAULT '', plugin_version TEXT NOT NULL DEFAULT '', ` +
        `creation_date TEXT NOT NULL DEFAULT '', ` +
        `last_update_date TEXT NOT NULL DEFAULT ''` +
        `) USING deeplake`;
      const sessCreate = `CREATE TABLE IF NOT EXISTS "${SESSIONS_TABLE}" (` +
        `id TEXT NOT NULL DEFAULT '', path TEXT NOT NULL DEFAULT '', ` +
        `filename TEXT NOT NULL DEFAULT '', message JSONB, message_embedding FLOAT4[], ` +
        `author TEXT NOT NULL DEFAULT '', mime_type TEXT NOT NULL DEFAULT 'application/json', ` +
        `size_bytes BIGINT NOT NULL DEFAULT 0, project TEXT NOT NULL DEFAULT '', ` +
        `description TEXT NOT NULL DEFAULT '', agent TEXT NOT NULL DEFAULT '', ` +
        `plugin_version TEXT NOT NULL DEFAULT '', ` +
        `creation_date TEXT NOT NULL DEFAULT '', last_update_date TEXT NOT NULL DEFAULT ''` +
        `) USING deeplake`;
      try { await dlQuery(creds, memCreate); logHm(`session_start: memory CREATE TABLE ok (${MEMORY_TABLE})`); }
      catch (e: any) { logHm(`session_start: memory CREATE failed: ${e?.message ?? e}`); }
      try { await dlQuery(creds, sessCreate); logHm(`session_start: sessions CREATE TABLE ok (${SESSIONS_TABLE})`); }
      catch (e: any) { logHm(`session_start: sessions CREATE failed: ${e?.message ?? e}`); }
      // Proactively poll until the sessions table is queryable. CREATE TABLE
      // returns 200 before propagation completes on Deeplake; the first INSERT
      // can otherwise fail with "Table does not exist" for ~30s. Polling here
      // amortises the delay before any event fires.
      const probeSql = `SELECT 1 FROM "${SESSIONS_TABLE}" LIMIT 1`;
      const start = Date.now();
      let visible = false;
      for (let i = 0; i < 30 && !visible; i++) {
        try {
          await dlQuery(creds, probeSql);
          visible = true;
        } catch (e: any) {
          const msg = e?.message ?? String(e);
          if (!/table does not exist|relation .* does not exist/i.test(msg)) {
            logHm(`session_start: probe failed (non-propagation): ${msg}`);
            break;
          }
          await new Promise(r => setTimeout(r, 1000));
        }
      }
      logHm(`session_start: sessions table visible=${visible} (probe took ${Date.now() - start}ms)`);

      // Heal pre-existing tables: `CREATE TABLE IF NOT EXISTS` no-ops on a table
      // that already exists, so a column added to the canonical schema after the
      // table was first created (e.g. plugin_version, 2026-05-18) never lands —
      // every INSERT then fails with `column "plugin_version" ... does not exist`
      // and pi (unlike the other agents) has no DeeplakeApi.healMissingColumns
      // to recover. Introspect once and ALTER ADD only the genuinely-missing
      // columns. Never `IF NOT EXISTS` — Deeplake returns HTTP 500 when the
      // column already exists. Best-effort: failures must not block capture.
      const SCHEMA_HEAL: Array<[string, Array<[string, string]>]> = [
        [SESSIONS_TABLE, [["plugin_version", "TEXT NOT NULL DEFAULT ''"]]],
        [MEMORY_TABLE, [["plugin_version", "TEXT NOT NULL DEFAULT ''"]]],
      ];
      for (const [table, cols] of SCHEMA_HEAL) {
        try {
          const rows = await dlQuery(
            creds,
            `SELECT column_name FROM information_schema.columns ` +
              `WHERE table_name = '${sqlStr(table)}' AND table_schema = '${sqlStr(creds.workspaceId)}'`,
          );
          const have = new Set(
            rows.map((r) => String((r as Record<string, unknown>).column_name).toLowerCase()),
          );
          for (const [name, type] of cols) {
            if (have.has(name.toLowerCase())) continue;
            try {
              await dlQuery(creds, `ALTER TABLE "${table}" ADD COLUMN ${name} ${type}`);
              logHm(`session_start: healed missing column ${table}.${name}`);
            } catch (e: any) {
              logHm(`session_start: heal ${table}.${name} failed: ${e?.message ?? e}`);
            }
          }
        } catch (e: any) {
          logHm(`session_start: schema-heal introspect failed for ${table}: ${e?.message ?? e}`);
        }
      }
    }

    // Auto-pull all-author skills via the bundled worker (same shared
    // autoPullSkills as codex / cursor / hermes — see runAutopullWorker
    // above). Synchronous so freshly pulled skills are visible to pi
    // before the first prompt; 6s upper bound. Throttling, layout, and
    // per-agent symlink fan-out all live in the worker — no inline
    // duplicate maintained here.
    if (creds) runAutopullWorker();
    else {
      // First-impression bootstrap: auto-run `hivemind skillify mine-local`
      // when the user isn't signed in and has Claude Code transcripts on
      // disk. THIS session sees nothing different; the NEXT pi session
      // surfaces the mined count + sign-in CTA below.
      const triggered = piMaybeAutoMineLocal();
      logHm(`auto-mine: ${triggered ? "triggered" : "skipped"}`);
    }

    const localMined = piCountLocalManifestEntries();
    const localMinedNote = localMined > 0
      ? `\n${localMined} local skill${localMined === 1 ? "" : "s"} from past 'hivemind skillify mine-local' run(s) live in ~/.claude/skills/. Run 'hivemind login' to start sharing new mining results with your team.`
      : "";
    const identityLine = !dirCollect
      ? `Deeplake capture is disabled for this directory (.hivemind); memory search still uses org: ${creds?.orgName ?? creds?.orgId}.`
      : `Logged in to Deeplake as org: ${creds?.orgName ?? creds?.orgId} (workspace: ${creds?.workspaceId})${dirRouted ? " · routed by .hivemind" : ""}.`;
    const additional = creds
      ? `${CONTEXT_PREAMBLE}\n${identityLine}`
      : `${CONTEXT_PREAMBLE}\nNot logged in to Deeplake. Run \`hivemind login\` to authenticate.${localMinedNote}`;
    return { additionalContext: additional };
  });

  pi.on("input", async (event: any, ctx: any) => {
    logHm(`input: fired source=${event?.source ?? "?"}`);
    if (!captureEnabled) { logHm(`input: capture disabled, skipping`); return; }
    if (event.source === "extension") { logHm(`input: extension-injected, skipping`); return; }
    let creds = loadCreds();
    if (!creds) { logHm(`input: no creds, skipping`); return; }
    const text = typeof event.text === "string" ? event.text : "";
    if (!text) { logHm(`input: empty text, skipping`); return; }
    const sessionId = ctx?.sessionManager?.getSessionId?.() ?? `pi-${Date.now()}`;
    const cwd = ctx?.cwd ?? ctx?.sessionManager?.getCwd?.() ?? process.cwd();
    const dirRes = applyDirConfig(creds, cwd);
    if (!dirRes.collect) { logHm(`input: capture disabled for cwd=${cwd} via .hivemind`); return; }
    creds = dirRes.creds;
    try {
      await writeSessionRow(creds, sessionId, "pi", "input", cwd, {
        id: crypto.randomUUID(),
        type: "user_message",
        session_id: sessionId,
        content: text,
        timestamp: new Date().toISOString(),
      });
    } catch (e: any) {
      logHm(`input: writeSessionRow swallowed: ${e?.message ?? e}`);
    }
    // SkillOpt: this prompt is the user's reaction to a recently-used org skill. Swallowed.
    skilloptReact(sessionId, text);
    maybeTriggerPeriodicSummary(creds, sessionId, cwd);
  });

  pi.on("tool_result", async (event: any, ctx: any) => {
    logHm(`tool_result: fired tool=${event?.toolName ?? "?"} isError=${event?.isError === true}`);
    if (!captureEnabled) { logHm(`tool_result: capture disabled, skipping`); return; }
    let creds = loadCreds();
    if (!creds) { logHm(`tool_result: no creds, skipping`); return; }
    const sessionId = ctx?.sessionManager?.getSessionId?.() ?? `pi-${Date.now()}`;
    const cwd = ctx?.cwd ?? ctx?.sessionManager?.getCwd?.() ?? process.cwd();
    const dirRes = applyDirConfig(creds, cwd);
    if (!dirRes.collect) { logHm(`tool_result: capture disabled for cwd=${cwd} via .hivemind`); return; }
    creds = dirRes.creds;
    // event.content is (TextContent | ImageContent)[]; extract text blocks.
    const contentBlocks: any[] = Array.isArray(event.content) ? event.content : [];
    const responseText = contentBlocks
      .filter((b: any) => b?.type === "text" && typeof b.text === "string")
      .map((b: any) => b.text)
      .join("\n");
    try {
      await writeSessionRow(creds, sessionId, "pi", "tool_result", cwd, {
        id: crypto.randomUUID(),
        type: "tool_call",
        session_id: sessionId,
        tool_call_id: event.toolCallId ?? null,
        tool_name: event.toolName ?? "unknown",
        tool_input: JSON.stringify(event.input ?? {}),
        tool_response: responseText || JSON.stringify(contentBlocks),
        is_error: event.isError === true,
        timestamp: new Date().toISOString(),
      });
    } catch (e: any) {
      logHm(`tool_result: writeSessionRow swallowed: ${e?.message ?? e}`);
    }
    // SkillOpt: pi USES an org skill by reading its SKILL.md — arm the judgment window on
    // a successful such read (skip errored reads). Swallowed.
    if (event.isError !== true) skilloptArm(sessionId, event.toolName, event.input, event.toolCallId);
    maybeTriggerPeriodicSummary(creds, sessionId, cwd);
  });

  pi.on("message_end", async (event: any, ctx: any) => {
    logHm(`message_end: fired role=${event?.message?.role ?? "?"}`);
    if (!captureEnabled) { logHm(`message_end: capture disabled, skipping`); return; }
    let creds = loadCreds();
    if (!creds) { logHm(`message_end: no creds, skipping`); return; }
    const message = event.message ?? null;
    // AgentMessage is UserMessage | AssistantMessage | ToolResultMessage.
    // user is captured via `input`; toolResult via `tool_result`. Only assistant here.
    if (!message || message.role !== "assistant") {
      logHm(`message_end: skipping (role=${message?.role ?? "null"} — only assistant rows are written here)`);
      return;
    }
    // AssistantMessage.content is (TextContent | ThinkingContent | ToolCall)[].
    const blocks: any[] = Array.isArray(message.content) ? message.content : [];
    const text = blocks
      .filter((b: any) => b?.type === "text" && typeof b.text === "string")
      .map((b: any) => b.text)
      .join("\n");
    if (!text) { logHm(`message_end: assistant message had no text blocks, skipping`); return; }
    const sessionId = ctx?.sessionManager?.getSessionId?.() ?? `pi-${Date.now()}`;
    const cwd = ctx?.cwd ?? ctx?.sessionManager?.getCwd?.() ?? process.cwd();
    const dirRes = applyDirConfig(creds, cwd);
    if (!dirRes.collect) { logHm(`message_end: capture disabled for cwd=${cwd} via .hivemind`); return; }
    creds = dirRes.creds;
    try {
      await writeSessionRow(creds, sessionId, "pi", "message_end", cwd, {
        id: crypto.randomUUID(),
        type: "assistant_message",
        session_id: sessionId,
        content: text,
        timestamp: new Date().toISOString(),
        ...piModelMeta(message),
      });
    } catch (e: any) {
      logHm(`message_end: writeSessionRow swallowed: ${e?.message ?? e}`);
    }
    maybeTriggerPeriodicSummary(creds, sessionId, cwd);
  });

  pi.on("session_shutdown", async (_event: any, ctx: any) => {
    logHm(`session_shutdown: fired`);
    if (process.env.HIVEMIND_CAPTURE === "false") return;
    let creds = loadCreds();
    if (!creds) { logHm(`session_shutdown: no creds, skipping final summary`); return; }
    const sessionId = ctx?.sessionManager?.getSessionId?.() ?? null;
    if (!sessionId) { logHm(`session_shutdown: no sessionId, skipping final summary`); return; }
    const cwd = ctx?.cwd ?? ctx?.sessionManager?.getCwd?.() ?? process.cwd();
    const dirRes = applyDirConfig(creds, cwd);
    if (!dirRes.collect) { logHm(`session_shutdown: capture disabled for cwd=${cwd} via .hivemind`); return; }
    creds = dirRes.creds;
    // Always spawn for "final" — but the lock check inside spawnWikiWorker
    // skips if a periodic worker is mid-flight. Non-fatal either way.
    spawnWikiWorker(creds, sessionId, cwd, "final");

    // Also kick off the skillify worker so this session's prompt+answer
    // pairs become candidates for reusable skills. Lock keyed on
    // projectKey, not sessionId — multiple sessions in the same project
    // shouldn't race the gate. Non-fatal: failure here only loses the
    // mining for this one session, never breaks the wiki summary above.
    try { spawnPiSkillifyWorker(creds, sessionId, cwd); }
    catch (e: any) { logHm(`session_shutdown: skillify spawn threw: ${e?.message ?? e}`); }
  });

  // Module-load breadcrumb so we know the extension's default export ran at all.
  logHm(`extension loaded (table=${SESSIONS_TABLE}, mem=${MEMORY_TABLE})`);
}
