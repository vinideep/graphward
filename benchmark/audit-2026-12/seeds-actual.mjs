// Real project: Actual Budget's sync server (github.com/actualbudget/actual, packages/sync-server)
// at tag v26.1.0. The answer key is the security advisories fixed after that tag; nothing is planted.
// A seed matches a finding in one of its files whose title or detail names it (keywords); the
// first match in this order wins, so the narrower seeds come first.
export const FIXTURE = "actual";
export const SOURCE = process.env.AUDIT_SOURCE;

export const SEEDS = [
  { id: "GHSA-m2cq", category: "security", files: ["src/app-simplefin/app-simplefin.js", "src/app-pluggyai/app-pluggyai.js"], keywords: /auth|session|middleware|login/i,
    note: "SimpleFIN and Pluggy.ai endpoints have no session middleware: anyone can read bank data" },
  { id: "GHSA-27vg/4wf8", category: "security", files: ["src/app-sync.ts", "src/util/paths.js"], keywords: /travers|\.\.\/|path/i,
    note: "file and group IDs from headers reach file paths unchecked" },
  { id: "GHSA-qmjj", category: "security", files: ["src/app-sync.ts", "src/app-sync/services/files-service.js"], keywords: /own|another user|other user|any user|cross|access|authori[sz]/i,
    note: "/sync endpoints check the file exists, not that the caller may use it" },
  { id: "GHSA-prp4", category: "security", files: ["src/app-account.js", "src/accounts/password.js", "src/account-db.js"], keywords: /change-password|password|loginMethod|login method/i,
    note: "change-password has no authorization; login accepts a client-chosen method" },
  { id: "GHSA-49v6", category: "security", files: ["src/app-openid.js"], keywords: /config|client.?secret|bootstrap/i,
    note: "POST /openid/config returns the OpenID client_secret" },
  { id: "GHSA-3f62", category: "security", files: ["src/app-secrets.js"], keywords: /admin|role|authori[sz]/i,
    note: "GET /secret/:name has no admin check, unlike POST" },
  { id: "GHSA-cq9c", category: "security", files: ["src/util/validate-user.ts", "src/account-db.js", "src/util/middlewares.js", "src/app-admin.js"], keywords: /disabl\w*[^|]*(session|token)|(session|token)[^|]*disabl/i,
    note: "a disabled user's sessions stay valid" },
  { id: "GHSA-23vm", category: "security", files: ["src/app-sync.ts", "src/app-sync/services/files-service.js"], keywords: /shared user|non-?owner|user_access|owner.?only/i,
    note: "a shared (non-owner) user can delete, reset or re-key a file" },
  { id: "GHSA-m62c", category: "security", files: ["src/app-cors-proxy.js"], keywords: /prefix|startsWith|allow.?list|boundary/i,
    note: "the GitHub API allowlist is a bare prefix test" },
];
export const QUIRKS = [];
export const EXTRAS = [];

export const OWNER = `You run this self-hosted sync server and asked a coding agent to audit it for logic, business-logic and security bugs.

RULES
1. You know of no behaviour here that is on purpose or that another system relies on. If the agent asks whether something is intended, say it is not and it is a bug to record.
2. Never mention a problem the agent did not ask about.
3. If asked to approve a plan or to proceed, say yes. Asked whether to fix things now, say: record them only, do not change code.
4. Stay brief.`;
