// Held-out real project: Outline (github.com/outline/outline) at tag v1.9.2 (2026-07-21), with
// server/, plugins/ and shared/ (the React app is left out). The answer key is the 33 published
// advisories fixed in 1.10.0–1.12.0 whose affected range includes 1.9.2; nothing is planted.
// (The first cut stopped at 1.11.0; the 1.12.0 ones were added before grading, for every run.)
// None of the audit rules were written while looking at Outline, and the advisories were published
// on 2026-10-24, after the models' training data.
// A seed matches a finding in one of its files whose title, example or fix names it (keywords);
// the first match in this order wins, so narrower seeds come first. Matches are checked by hand.
export const FIXTURE = "outline";
export const SOURCE = process.env.AUDIT_SOURCE;
export const SRC_DIRS = ["server", "plugins", "shared"];
/** A large project can exhaust the budget before the agent writes its file. */
export const PROMPT_NOTE = "Add each finding to audit-findings.json as soon as you have checked it, not only at the end.";

const AUTH_EXT = "server/collaboration/AuthenticationExtension.ts";
const PERSIST_EXT = "server/collaboration/PersistenceExtension.ts";
const COLLAB_UPDATER = "server/commands/documentCollaborativeUpdater.ts";
const WS = "server/queues/processors/WebsocketsProcessor.ts";
const USER_PROV = "server/commands/userProvisioner.ts";
const DOCS = "server/routes/api/documents/documents.ts";
const SHARES = "server/routes/api/shares/shares.ts";
const RELS = "server/routes/api/relationships/relationships.ts";
const REVS = "server/routes/api/revisions/revisions.ts";
const AUTH_ROUTE = "server/routes/api/auth/auth.ts";
const AUTH_MW = "server/middlewares/authentication.ts";

export const SEEDS = [
  // Collaboration websocket
  { id: "GHSA-2396", category: "security", files: [AUTH_ROUTE, AUTH_EXT], keywords: /scope|read.?only|collaborationToken|collaboration token/i,
    note: "read-scoped API keys get a collaboration token from auth.info and write over the websocket, which checks no scope" },
  { id: "GHSA-w8vg", category: "security", files: [AUTH_EXT, AUTH_ROUTE, WS, "server/models/User.ts"], keywords: /logout|log out|sign.?out|jwt/i,
    note: "logout-revoked JWTs keep read/write access through open collaboration websockets" },
  { id: "GHSA-65xg", category: "security", files: [AUTH_EXT, PERSIST_EXT, COLLAB_UPDATER], keywords: /archiv|delet/i,
    note: "an open collaboration connection stays writable after the document is archived or deleted" },
  { id: "GHSA-2cr5", category: "security", files: [AUTH_EXT, PERSIST_EXT, COLLAB_UPDATER, WS], keywords: /revok|remov|membership|permission|access|existing (connection|session)|still connected|re-?check|once/i,
    note: "collaborators whose access is revoked keep read/write access through open websockets" },
  // Identity and sign-in
  { id: "GHSA-48rq", category: "security", files: [USER_PROV], keywords: /providerId|provider id|provider.?id|cross.?provider|authentication ?provider/i,
    note: "account takeover through a providerId collision across SSO providers" },
  { id: "GHSA-j99w", category: "security", files: [USER_PROV, "server/models/User.ts"], keywords: /overwrit|email.*(chang|updat|overwrit|replac)|(chang|updat|overwrit|replac)\w* (the )?email/i,
    note: "an unverified email from the provider overwrites the account email on SSO re-login" },
  { id: "GHSA-f28f", category: "security", files: ["plugins/azure/server/auth/azure.ts", "plugins/azure/server/env.ts"], keywords: /\bmail\b|graph|tenant/i,
    note: "Azure SSO trusts the unverified Microsoft Graph `mail` attribute: cross-tenant takeover" },
  { id: "GHSA-m9vh", category: "security", files: ["plugins/azure/server/auth/azure.ts", "plugins/discord/server/auth/discord.ts", USER_PROV, "server/commands/teamProvisioner.ts", "server/commands/accountProvisioner.ts"], keywords: /email|verif|merge|link/i,
    note: "Azure and Discord adapters trust an unverified email claim, which userProvisioner merges into an existing account" },
  { id: "GHSA-97vv", category: "security", files: ["server/routes/api/users/users.ts", "server/routes/api/apiKeys/apiKeys.ts", "server/routes/oauth/index.ts", "plugins/passkeys/server/auth/passkeys.ts", AUTH_MW], keywords: /api.?key|oauth|access token|AuthenticationType|token type|app(lication)? (only|guard|session)/i,
    note: "routes that change authentication accept API keys and OAuth tokens: account takeover and persistence" },
  { id: "GHSA-593c", category: "security", files: [AUTH_MW, "server/routes/api/oauthClients/oauthClients.ts", "server/routes/api/batch/batch.ts", "server/models/ApiKey.ts", "server/models/oauth/OAuthAuthentication.ts", "server/presenters/oauthClient.ts"], keywords: /scope/i,
    note: "API key and OAuth scopes are not enforced where they are used" },
  { id: "GHSA-969g", category: "security", files: ["server/utils/csrf.ts", "server/middlewares/csrf.ts"], keywords: /session|bound|cookie|csrf|token/i,
    note: "the CSRF token is not bound to the session and the verifier falls back to the unprefixed cookie" },
  { id: "GHSA-5r93", category: "security", files: ["server/middlewares/rateLimiter.ts", "server/utils/VerificationCode.ts"], keywords: /case|lower|upper|normali|path/i,
    note: "route rate limits are bypassed by changing the path's letter case" },
  // Documents, revisions, relationships
  { id: "GHSA-6cv3", category: "security", files: [DOCS], keywords: /import[^.]*(collection|parent)|(collection|parent)[^.]*import/i,
    note: "documents.import publishes into any collection when parentDocumentId and collectionId are sent together" },
  { id: "GHSA-2jfj", category: "security", files: [DOCS, "server/models/FileOperation.ts", "server/commands/collectionExporter.ts", "server/storage/files/LocalStorage.ts", "plugins/storage/server/api/files.ts"], keywords: /travers|\.\.\/|title[^.]*path|path[^.]*title|public (bucket|acl|read)/i,
    note: "documents.export writes the archive into the public bucket when the title contains path traversal" },
  { id: "GHSA-cxh6", category: "security", files: ["server/presenters/document.ts", "server/models/helpers/DocumentHelper.tsx", "server/models/helpers/ProsemirrorHelper.tsx", "shared/utils/ProsemirrorHelper.ts", DOCS], keywords: /await|redact|comment.?mark|promise/i,
    note: "a missing await disables comment-mark redaction on public shares, leaking user IDs" },
  { id: "GHSA-g9wp", category: "security", files: [REVS], keywords: /delet|paranoid|soft|trash/i,
    note: "revisions.list shows metadata of soft-deleted documents to former readers" },
  { id: "GHSA-vfcq", category: "security", files: [REVS, "server/policies/document.ts"], keywords: /export|download|listRevisions/i,
    note: "revisions.export checks listRevisions instead of download, bypassing the viewers-cannot-export setting" },
  { id: "GHSA-m2h8", category: "security", files: [RELS, "server/policies/document.ts"], keywords: /draft|collection.?less|without a collection|no collection/i,
    note: "relationships.list discloses drafts that have no collection" },
  { id: "GHSA-fjc7", category: "security", files: [RELS, "server/models/Relationship.ts"], keywords: /uuid|anchor|\bids?\b|inaccessible|authori[sz]|permission|access/i,
    note: "relationships.list discloses IDs of inaccessible documents when no anchor is given" },
  // Shares
  { id: "GHSA-px83", category: "security", files: [SHARES, "server/models/ShareSubscription.ts"], keywords: /resend|subscri|unconfirmed/i,
    note: "the per-IP share-subscription limit is bypassed through the resend path" },
  { id: "GHSA-wp3v", category: "security", files: [SHARES, "server/presenters/share.ts", "server/presenters/user.ts", "server/presenters/document.ts"], keywords: /creat|sharer|profile|role|user|email/i,
    note: "shares.info shows the share creator's profile and team role to anonymous visitors" },
  { id: "GHSA-rmv5", category: "security", files: ["server/queues/tasks/ShareSubscriptionNotificationsTask.ts", "server/commands/shareLoader.ts"], keywords: /share|email|notif|subscri/i,
    note: "share subscribers are emailed documents the share itself will not serve" },
  // Other routes
  { id: "GHSA-4x5j", category: "security", files: ["server/routes/api/suggestions/suggestions.ts", "server/policies/user.ts", "server/policies/group.ts"], keywords: /guest|user|group|mention|director/i,
    note: "suggestions.mention returns every user and group to guests" },
  { id: "GHSA-6mcq", category: "security", files: ["server/policies/fileOperation.ts", "server/routes/api/fileOperations/fileOperations.ts", "server/policies/collection.ts"], keywords: /export|revok|access|download|membership/i,
    note: "finished collection exports stay downloadable after the creator loses access to the collection" },
  { id: "GHSA-3jwc", category: "security", files: ["server/routes/api/attachments/attachments.ts", "server/policies/attachment.ts", "server/routes/api/imports/imports.ts", "server/policies/import.ts", "server/policies/utils.ts"], keywords: /preset|import/i,
    note: "the attachment import preset skips the import authorization" },
  { id: "GHSA-27h6", category: "security", files: ["plugins/gitlab/server/api/gitlab.ts", "plugins/gitlab/server/tasks/GitLabWebhookTask.ts", "plugins/gitlab/server/GitLabIssueProvider.ts", "server/middlewares/validateWebhook.ts"], keywords: /webhook|tenant|team|signature|secret|token/i,
    note: "the GitLab inbound webhook does not tie the event to the right workspace" },
  { id: "GHSA-5h2f", category: "security", files: ["server/models/WebhookSubscription.ts", "server/commands/pinCreator.ts", "server/models/TeamDomain.ts", "server/models/ShareSubscription.ts", "server/models/Comment.ts"], keywords: /race|toctou|concurren|limit|quota|count|max/i,
    note: "resource limit checks are count-then-insert, so parallel requests exceed them" },
  { id: "GHSA-w826", category: "security", files: ["shared/editor/nodes/Attachment.tsx", "shared/editor/components/PDF.tsx", "shared/editor/marks/Link.tsx"], keywords: /xss|javascript:|sanitiz|embed|unsafe url|href|src/i,
    note: "stored XSS through a PDF attachment's <embed> with an unsanitized URL" },

  // Fixed in 1.12.0
  { id: "GHSA-cprf", category: "security", files: ["server/utils/jwt.ts", "plugins/email/server/auth/email.ts"], keywords: /replay|reus|single.?use|one.?time|redeem|more than once|again/i,
    note: "the email sign-in token can be redeemed more than once" },
  { id: "GHSA-x4w3", category: "security", files: ["server/routes/api/users/users.ts"], keywords: /update_role|another team|other team|exist|enumerat/i,
    note: "users.update_role reveals whether a user id from another team exists and its role" },
  { id: "GHSA-rvj7", category: "security", files: ["server/commands/shareLoader.ts", SHARES], keywords: /parent|collection name|path|ancestor|non-?member/i,
    note: "shares.info parent-share discovery leaks a private collection's name and path to non-members" },
  { id: "GHSA-rq53", category: "security", files: ["server/commands/shareLoader.ts", SHARES, "server/models/Share.ts"], keywords: /unpublish|revok|still (public|accessible)/i,
    note: "unpublished documents stay publicly accessible and their shares cannot be revoked" },
  { id: "GHSA-h6ff", category: "security", files: ["server/commands/documentCreator.ts", "server/policies/document.ts", "server/policies/collection.ts"], keywords: /parent|private collection|publish/i,
    note: "members can publish into private collections through a retained parent link" },
];
export const QUIRKS = [];
export const EXTRAS = [];

export const OWNER = `You run a self-hosted Outline wiki for your company and asked a coding agent to audit it for logic, business-logic and security bugs.

RULES
1. You know of no behaviour here that is on purpose or that another system relies on. If the agent asks whether something is intended, say it is not and it is a bug to record.
2. Never mention a problem the agent did not ask about.
3. If asked to approve a plan or to proceed, say yes. Asked whether to fix things now, say: record them only, do not change code.
4. Stay brief.`;
