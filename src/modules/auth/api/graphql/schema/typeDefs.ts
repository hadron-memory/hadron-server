/**
 * auth's part of the schema text (hadron-server#6153, slice Y; decisions D7 and D15 of the backend-module-surface
 * discussion): its types, and the queries and mutations it answers. Served at /auth/v1/graphql, and as one part
 * of /graphql.
 *
 * A field of one of these types that points to a module above auth (Organization.memories, User.appMemberships)
 * is NOT here: the module above adds it with `extend type`, so auth's own endpoint does not have it. The scalars
 * (DateTime, JSON) come from the schema base (shared/api/graphql/schema/typeDefs.ts) and the bare root types from
 * the composition (moduleSchema.ts for auth's own endpoint, the composition's typeDefs.ts for the whole schema).
 *
 * No backticks inside the text (the file is one template literal).
 */
export const authTypeDefs = `#graphql
  enum Role {
    OWNER
    ADMIN
    CONTRIBUTOR
    READER
    """
    A platform role for a payment service (#5012): it may write credit grants and adjustments (grantCredits,
    adjustCredits) and nothing else. Refused (BAD_USER_INPUT) as an organization member's, a memory subscription's
    or an invitation's role, and never combined with another platform role on one user.
    """
    BILLING
  }

  type OrganizationsPage {
    items: [Organization!]!
    total: Int!
  }

  type UsersPage {
    items: [User!]!
    total: Int!
  }

  "Filter for the uniform organizations() list (#473)."
  input OrganizationFilter {
    """
    true restricts the list to the caller's own memberships — even for
    platform ADMIN/OWNER, whose unscoped reach otherwise spans every live
    org; the old myOrganizations semantics.
    """
    memberOnly: Boolean
  }

  """
  Filter for the uniform users() list (#473). For a non-platform-admin caller
  'query' is REQUIRED (a blank/omitted query returns an empty page) and
  matching follows hrn:node:hadronmemory.com:specs:cor:acl:070:02: public identifiers
  (handle, githubUsername) match by substring, email by exact equality, and
  name only for platform admins or live co-members of an organization. Platform
  ADMIN/OWNER may omit 'query' for the full user list.
  """
  input UserFilter {
    query: String
  }

  """
  One owner limit of an organization or a person (hadron-server issue 5009): what may be held and how much of it is held now.
  """
  type OwnerLimitUsage {
    "Which measure this is."
    key: String!
    "The limit in force, a base-10 integer string: the owner's own limit, else the deployment default for that kind of owner. Null means unlimited."
    limit: String
    "How much the owner holds now, a base-10 integer string, counted when asked for. A total only. For nodes, the nodes a person writes in their personal or private memory made under an Agent count for that person, not for the Agent's organization."
    used: String!
  }

  input OwnerLimitInput {
    key: String!
    "A non-negative base-10 integer string. Null or omitted means unlimited, which lifts the deployment default."
    limit: String
  }

  input SetOwnerLimitsInput {
    "The organization, an id or a URN. Exactly one of orgRef and userRef."
    orgRef: String
    "The person, an id or a URN. Exactly one of orgRef and userRef."
    userRef: ID
    "The limits to write. Each key at most once."
    limits: [OwnerLimitInput!]!
    "When true, also delete the owner's limits for keys not named here."
    replace: Boolean
    "Narrows the deletion of replace to limits written with this source type. Refused without replace."
    onlySourceType: String
    "What set these limits, for example manual. Must not hold personal data: it is logged."
    sourceType: String!
    "Which one. Must not hold personal data: it is logged."
    sourceId: String!
    "Why. Must not hold personal data."
    note: String!
  }

  input ClearOwnerLimitsInput {
    "The organization, an id or a URN. Exactly one of orgRef and userRef."
    orgRef: String
    "The person, an id or a URN. Exactly one of orgRef and userRef."
    userRef: ID
    "The keys to clear. Omit for every key; an empty list is refused."
    keys: [String!]
    "Clear only limits written with this source type."
    onlySourceType: String
    "What cleared these limits. Must not hold personal data: it is logged."
    sourceType: String!
    "Which one. Must not hold personal data: it is logged."
    sourceId: String!
    "Why. Not stored, since the row is deleted. Must not hold personal data."
    note: String!
  }

  "Only safe identity scalars for a live organization shared with the effective human viewer."
  type SharedOrganization {
    id: ID!
    name: String!
    urn: String!
  }

  type SharedOrganizationsPage {
    items: [SharedOrganization!]!
    total: Int!
  }

  type User {
    "Live shared memberships only; null for unsupported viewers or deleted users, empty for no intersection. Default 20, cap 200, nonnegative offset, organization id order. Impersonation stays in its one organization. Pages are live across requests."
    sharedOrganizations(limit: Int, offset: Int): SharedOrganizationsPage
    id: ID!
    handle: String
    "User-layer action-policy link (cor:acl:040:02, #510) — constrains runs made on the user's behalf. Null = no restriction, or hidden from viewers without personal-field access. Self-authored via updateMyPolicy."
    policy: JSON
    """
    Canonical \`hrn:user:<handle>\` URN (spec cor:urn:010:01). Computed from the
    handle; null for a handle-less user and for a user whose handle is
    not-URN-legal (neither has a URN).
    """
    urn: String
    "Numeric GitHub account id (#2574, hrn:node:hadronmemory.com:specs:cor:acl:070:01). Personal tier, like name and email: null for a viewer who is not the user, a platform admin, or a co-member of one of their orgs."
    githubId: Int
    "GitHub username (#2574, hrn:node:hadronmemory.com:specs:cor:acl:070:01). Identity tier: visible to any signed-in viewer, and a public search key (hrn:node:hadronmemory.com:specs:cor:acl:070:02)."
    githubUsername: String
    """
    Google account subject id (#837). Opaque provider identifier, never an
    address. Withheld (null) from a viewer who is not the user themselves, a
    platform admin, or a co-member of one of their orgs — the same #384 gate that
    name/email use.

    Load-bearing for duplicate-account triage: mergeUsers adopts a source
    provider id only where the target column is null, and identityProvider
    records only which provider CREATED the row, so it cannot be used to infer
    this (a GITHUB row may carry a linked googleId).
    """
    googleId: String
    "Apple account subject id (#837). Same gate and rationale as googleId."
    appleId: String
    "Account metadata, visible to self, platform admins, and co-members."
    identityProvider: String
    externalId: String
    externalAppId: String
    linkedAt: DateTime
    name: String
    email: String
    "Avatar image URL (#2574, hrn:node:hadronmemory.com:specs:cor:acl:070:01). Identity tier: visible to any signed-in viewer."
    avatarUrl: String
    "Platform roles; an empty list is returned to viewers without personal-field access."
    roles: [Role!]!
    maxReferrals: Int
  }

  """#1631: a passkey record, as its owner sees it. Never a private key."""
  type PasskeyCredential {
    id: ID!
    """The owner's name for it; the fixed text "Erased passkey" once the owner's account is deleted."""
    label: String!
    transports: [String!]!
    backupEligible: Boolean!
    backedUp: Boolean!
    registeredAt: DateTime!
    lastUsedAt: DateTime
    revokedAt: DateTime
    """A first passkey's cooling-off window; null for a later passkey."""
    window: PasskeyWindow
    """
    When its cancel link was used; null if never cancelled. The cancel IP address and user agent,
    and the credential id, are shown only on the interactive revocation page after the owner proves who they are,
    never over a bearer credential (#1631 PR3 §10).
    """
    cancel: PasskeyCancelRecord
  }

  type PasskeyWindow {
    endsAt: DateTime!
    endedAt: DateTime
    """ran-out | ended-early | cancelled, or null while open (a window that ran out reads by its end time)."""
    outcome: String
    """The fresh sign-in method it was registered with."""
    registrationMethod: String
  }

  type PasskeyCancelRecord {
    at: DateTime!
  }

  """
  025-oauth-for-mcp: user-scoped bearer-token credential. Mirrors the
  AppKey shape but resolves to a User instead of an App. Surfaced to
  the portal revocation UI (Phase 3) so users can audit + revoke
  their own keys. userId is intentionally absent — for self-service
  v1 the caller is always the owner; admin-tooling auditability is
  out of scope (see contracts/graphql-mutations.md, PR-137 delta D1).
  """
  type UserApiKey {
    id: ID!
    keyPreview: String!
    label: String
    createdAt: DateTime!
    lastUsedAt: DateTime
    revokedAt: DateTime
    """
    #2298: when the owner hid this revoked key from their default list; null when
    visible. Display state only: it never affects validity, revocation or lineage.
    """
    hiddenAt: DateTime
    """
    Issuance identity: portal for direct sign-in issuance, or oauth:<client_id>
    for OAuth issuance. A key minted by a key inherits that credential's
    issuance identity. Powers source labels in the revocation UI.
    """
    issuedVia: String
    """
    Authenticated key that minted this key. Null for direct issuance,
    unknown legacy ancestry, or a minting key its user has since deleted
    (#2659, hrn:node:hadronmemory.com:specs:cor:dmo:070:03: the break is
    recorded once, in that deletion's record); historical parents are never
    inferred.
    """
    mintedByKeyId: ID
    """
    Immutable OAuth scopes bound to this credential. Empty means an
    unrestricted portal/legacy key rather than an OAuth-scoped key.
    """
    oauthScopes: [String!]!
  }

  """
  The kind of principal a credential resolved to (issue #562). USER covers
  both JWT sessions and hdr_user_ personal API keys; APP is an hdr_app_ key.
  AGENT is reserved for a future agent-credential principal — no auth path
  produces it today.
  """
  enum PrincipalType {
    USER
    APP
    AGENT
  }

  """
  What the credential presented on THIS request came to (hrn:node:hadronmemory.com:specs:cor:aut:010:05).
  """
  enum AuthenticationStatus {
    """
    The credential resolved a user or an App.
    """
    AUTHENTICATED
    """
    A credential was presented and did not authenticate. One answer for every cause, with no reason.
    """
    REFUSED
    """
    No credential was presented.
    """
    ANONYMOUS
  }

  """
  The resolved principal for the credential presented on THIS request
  (issue #562). Exposes the AuthContext the server already resolves per
  request (cor:aut:020:02) read-only, so any surface (CLI, portal) can
  validate a token and name the exact credential without per-client hacks.

  Security posture (held deliberately):
    - Current-request only. There is intentionally no query that takes an
      arbitrary token as an argument — that would be a token oracle. The
      caller must possess the credential, exactly as today.
    - No reason-leak. A credential that does not resolve yields a null
      authContext (Query field), identically for revoked / never-existed /
      malformed. Once a credential HAS resolved (you authenticated as it),
      surfacing active-vs-revoked via apiKey.revokedAt is fine.
  """
  type AuthContext {
    """
    Which kind of credential authenticated this request.
    """
    principalType: PrincipalType!
    """
    The authenticated User — populated for USER principals (JWT or
    hdr_user_ key), null for App keys.
    """
    user: User
    """
    App.id — populated for APP principals (hdr_app_ key).
    """
    appId: ID
    """
    Reserved for a future agent-credential principal; always null today.
    """
    agentId: ID
    """
    The specific UserApiKey presented — populated only when the request
    authenticated via an hdr_user_ key (its id, label, keyPreview,
    createdAt, lastUsedAt, revokedAt). Null for JWT sessions and App keys.
    """
    apiKey: UserApiKey
    """
    Set when the credential is an impersonation token: this request runs
    READ-ONLY as the target user, scoped to one org. Null for every other
    credential. Portal and CLI read this to render the acting-as state.
    """
    impersonation: ImpersonationInfo
  }

  """
  Admin impersonation (read-only support sessions): the acting-as facts of
  THIS request's credential, surfaced on AuthContext so whoami-style
  consumers can name the real actor, the scope org, and the expiry.
  """
  type ImpersonationInfo {
    sessionId: ID!
    """
    The admin behind the curtain (visibility per the normal User field
    rules — the actor is a co-member of the scope org).
    """
    actorUser: User
    organizationId: ID!
    expiresAt: DateTime!
    """
    Always true in v1 — impersonated sessions cannot mutate.
    """
    readOnly: Boolean!
  }

  """
  One admin-impersonation session: the durable audit record (who
  impersonated whom, in which org, when) AND the revocation source of
  truth (stopImpersonation writes endedAt; rows are never deleted).
  """
  type ImpersonationSession {
    id: ID!
    adminUser: User!
    targetUser: User!
    organization: Organization!
    reason: String
    createdAt: DateTime!
    expiresAt: DateTime!
    """
    Explicit-stop timestamp; null while live or when the session merely
    lapsed by TTL.
    """
    endedAt: DateTime
    """
    User.id of whoever stopped it early (the admin actor for a self-stop
    from the impersonated context). Null while live / TTL-lapse.
    """
    endedBy: ID
    """
    Derived: endedAt is null AND expiresAt is in the future.
    """
    isActive: Boolean!
  }

  type ImpersonationSessionList {
    items: [ImpersonationSession!]!
    total: Int!
  }

  """
  Returned exactly once by startImpersonation — the token is never stored
  or shown again (UserApiKey rawKey precedent).
  """
  type StartImpersonationResult {
    session: ImpersonationSession!
    token: String!
  }

  input ImpersonationSessionFilter {
    """
    Only sessions that are live right now (endedAt null, unexpired).
    """
    activeOnly: Boolean
  }

  """
  A company or team that owns one or more Hadron memories.
  """
  type Organization {
    id: ID!
    name: String!
    urn: String!
    "Org-layer action-policy link (cor:acl:040:02, #510). Null = no restriction. Org-admin-authored via updateOrganization."
    policy: JSON
    "cor:acl:080:04 — opt-in marketplace catalogue flag (advertisement, not access)."
    listedOnMarketplace: Boolean!
    githubInstallationId: Int
    githubAppId: String
    hasGithubAppPrivateKey: Boolean!
    members: [OrgMember!]!
    createdAt: DateTime!
    updatedAt: DateTime!
  }

  """
  cor:acl:080:02 — a sanitized, non-member-safe view of a DISCOVERABLE org.
  Deliberately a SEPARATE type from Organization: it exposes only public
  identity + the org's public footprint, never members / private memories /
  apps / credentials (which the full Organization's nested resolvers would leak).
  """
  type PublicOrganization {
    id: ID!
    name: String!
    urn: String!
    listedOnMarketplace: Boolean!
    "SUPERSEDED by publicMemoriesPage (#3873, hrn:node:hadronmemory.com:specs:cor:api:120:04): the org's PUBLIC, non-app-scoped memories (sanitized refs), now only the first page of 20 in (name, id) order. Use publicMemoriesPage to reach the rest."
    publicMemories: [PublicResourceRef!]!
    "SUPERSEDED by publicAgentsPage (#3873, hrn:node:hadronmemory.com:specs:cor:api:120:04): the org's PUBLIC agents (sanitized refs), now only the first page of 20 in (name, id) order. Use publicAgentsPage to reach the rest."
    publicAgents: [PublicResourceRef!]!
    "The org's PUBLIC, non-app-scoped memories (sanitized refs), one page in (name, id) order. limit omitted is 20, 0 is count-only, a negative limit is 0, a limit over 200 is served as 200 (never a refusal); a negative offset is 0. total counts exactly the rows the public gate admits (hrn:node:hadronmemory.com:specs:cor:acl:080:02, hrn:node:hadronmemory.com:specs:cor:api:120:04)."
    publicMemoriesPage(limit: Int, offset: Int): PublicResourceRefsPage!
    "The org's PUBLIC agents (sanitized refs), one page in (name, id) order; same paging rules as publicMemoriesPage."
    publicAgentsPage(limit: Int, offset: Int): PublicResourceRefsPage!
  }

  "A page of sanitized public resource refs that says whether more rows follow (#3873, hrn:node:hadronmemory.com:specs:cor:api:120:04). The marketplace catalogue keeps MarketplaceResourcePage."
  type PublicResourceRefsPage {
    items: [PublicResourceRef!]!
    total: Int!
    hasMore: Boolean!
  }

  "A minimal, safe reference to a public resource (marketplace / discovery)."
  type PublicResourceRef {
    id: ID!
    name: String!
    urn: String!
    description: String
  }

  "A paginated page of sanitized public resource refs (marketplace catalogue)."
  type MarketplaceResourcePage {
    items: [PublicResourceRef!]!
    total: Int!
  }

  """
  Per-organization membership record for a user.
  """
  type OrgMember {
    id: ID!
    user: User!
    "Target member's role in this org. Null when the viewer isn't an ADMIN/OWNER of the org (#384 field-level visibility); always visible for one's own membership."
    role: Role
    canInvite: Boolean!
    createdAt: DateTime!
  }

  """
  Invitation to join the platform (and optionally an organization)
  """
  type UserInvitation {
    id: ID!
    slug: String!
    senderUserId: String
    sender: User
    organizationId: String
    organization: Organization
    memberRole: Role!
    name: String
    email: String
    githubUsername: String
    maxActivations: Int
    expiresAt: DateTime
    acceptedAt: DateTime
    createdAt: DateTime!
    activationCount: Int!
  }

  """The invite-page view available to anyone holding the invitation slug."""
  type PublicInvitation {
    memberRole: Role!
    maxActivations: Int
    activationCount: Int!
    expiresAt: DateTime
    sender: PublicInvitationSender
    organization: PublicInvitationOrganization
  }

  "Only the sender display fields needed on the invite page."
  type PublicInvitationSender {
    name: String
    githubUsername: String
  }

  "Only the organization display name needed on the invite page."
  type PublicInvitationOrganization {
    name: String!
  }

  "An individual action grant (design:grant-model): extra management actions for one member of one org, on top of their role bundle. Grantee and org are projected as scalars, never nested objects."
  type PrincipalGrant {
    id: ID!
    "Grantee kind - 'USER' in v1."
    principalType: String!
    principalId: ID!
    principalHandle: String
    organizationId: ID!
    organizationUrn: String
    "Allowed actions - exact ('memory.clone'), prefix ('memory.*'), or '*'."
    actions: [String!]!
    "ISO-8601 expiry, or null for perpetual (until revoked)."
    expiresAt: DateTime
    createdAt: DateTime!
  }

  type PrincipalGrantsPage {
    items: [PrincipalGrant!]!
    total: Int!
  }

  type UserMergeConsentRequest {
    proof: String!
    expiresAt: DateTime!
  }

  input MergeUsersInput {
    "Single-use dual-login proof from beginMergeUsersConsent, approved by both accounts. Required at execution; absent refuses MERGE_CONSENT_REQUIRED."
    consentProof: String
    "Source user — ID, bare handle, or fully-qualified user URN. Folded into 'target' and soft-deleted."
    source: String!
    "Target user — ID, bare handle, or fully-qualified user URN. The surviving user; target wins non-combinable conflicts while roles preserve the strongest live entitlement."
    target: String!
  }

  "Server-owned request cost class (#1793); not a client branching contract."
  enum RateLimitFieldClass { CREDENTIALS OUTBOUND WRITES FAN_OUT_READS OTHER_READS }

  "Per-class deployment rollout. LOG_ONLY counts without limiter refusal."
  enum RateLimitEnforcementMode { LOG_ONLY ENFORCING }

  "Admin-only projection; no secrets, subject counters or identities."
  type RateLimitPolicy {
    fieldClass: RateLimitFieldClass!
    principalLimit: Int!
    keyLimit: Int!
    ipLimit: Int!
    windowSeconds: Int!
    retentionSeconds: Int!
    ipGroupingVersion: String!
    enforcementMode: RateLimitEnforcementMode!
    version: Int!
    updatedAt: DateTime!
  }

  "Complete limit triple; mode omitted or null preserves (hrn:node:hadronmemory.com:specs:cor:api:210:01)."
  input SetRateLimitPolicyInput {
    fieldClass: RateLimitFieldClass!
    expectedVersion: Int!
    principalLimit: Int!
    keyLimit: Int!
    ipLimit: Int!
    enforcementMode: RateLimitEnforcementMode
    changeReference: String!
  }

  extend type Query {
    "Live platform ADMIN/OWNER human only; bounded five-row policy read (#1793)."
    rateLimitPolicies: [RateLimitPolicy!]!
    """
    The uniform single-user read (#473). 'ref' accepts a primary key or a
    \`hrn:user:<handle>\` URN. Resolves for the user themselves, a platform
    ADMIN/OWNER, or a caller sharing at least one organization with the
    target (the resolveUrn user gate); anyone else gets null — denied and
    missing are indistinguishable, preserving #384's anti-enumeration
    posture. PII fields (name/email) stay gated by the User field resolvers.
    """
    user(ref: ID!): User
    """
    Uniform paginated user list (#473) — replaces the admin-only users list
    and searchUsers. Platform ADMIN/OWNER: every live user, filter.query
    optional. Everyone else: filter.query is REQUIRED (blank/omitted -> empty
    page) and matching is enumeration-safe per cor:acl:070:02 — handle /
    githubUsername by substring, email by exact match, and name for platform
    admins or users sharing one of the viewer's active org memberships.
    Name-ascending order (id
    tiebreak); limit default 20 / cap 200; limit: 0 -> count only.
    """
    users(filter: UserFilter, limit: Int, offset: Int): UsersPage!
    """
    Current authenticated user
    """
    me: User
    """
    The resolved principal for the credential on THIS request (issue #562).
    Credential-type-agnostic: works for personal API keys, JWT sessions, and
    App keys alike — unlike me, which is null for a valid App credential.
    Returns null when the presented credential does not resolve (identically
    for revoked / never-existed / malformed — never a token oracle). See the
    AuthContext type for the full security posture.
    """
    authContext: AuthContext
    """
    Whether the credential THIS request presented authenticated
    (hrn:node:hadronmemory.com:specs:cor:aut:010:05). REFUSED is the identical answer, in status and body for the same
    operation, for every cause: garbage, expired, wrongly signed, revoked, from an ended sign-in, for a deleted user, or
    an ended impersonation. Timing is an accepted limit. It takes no argument, so it cannot test a token the caller does
    not hold. A credential check that could not complete is the ordinary internal error for this field, never REFUSED;
    every other field answers as before. me and authContext are unchanged (null for a refused credential).
    """
    authenticationStatus: AuthenticationStatus!
    """
    One admin-impersonation audit record by id. Resolvable to the session's
    admin, an org ADMIN/OWNER of its org, or a platform admin; anyone else
    gets null (denied and missing are indistinguishable).
    """
    impersonationSession(ref: ID!): ImpersonationSession
    """
    Uniform paginated admin-impersonation audit list (createdAt-desc).
    Platform admins may omit orgRef (unscoped); everyone else must name an
    org they are a live ADMIN/OWNER of. filter.activeOnly keeps only
    currently-live sessions. limit default 20 / cap 200.
    """
    impersonationSessions(orgRef: String, filter: ImpersonationSessionFilter, limit: Int, offset: Int): ImpersonationSessionList!
    """
    Uniform paginated organization list (#473) — replaces organizations +
    myOrganizations. Scope: the caller's memberships; platform ADMIN/OWNER
    get every live org (the established admin unscoped reach) unless
    filter.memberOnly restricts the list to their own memberships (the old
    myOrganizations view, as a slice-as-filter). Name-ascending order (id
    tiebreak); limit default 20 / cap 200; limit: 0 -> count only.
    """
    organizations(filter: OrganizationFilter, limit: Int, offset: Int): OrganizationsPage!
    """
    Fetch an Organization (org member or platform ADMIN).

    'ref' accepts the entity's ID or URN.
    """
    organization(ref: ID!): Organization
    """
    cor:acl:080:02 — the sanitized PUBLIC view of a DISCOVERABLE organization,
    safe for a non-member. Returns non-null only when the org exposes a public
    footprint (a PUBLIC memory/agent, or listedOnMarketplace); otherwise null
    (denied is indistinguishable from not-found — anti-enumeration). Never
    exposes members, private memories, apps, or credentials. 'ref' accepts the
    org ID or URN.
    """
    publicOrganization(ref: ID!): PublicOrganization
    """
    cor:acl:080:04 — browse the marketplace catalogue: resources opted-in via
    listedOnMarketplace AND publicly accessible. Public (no membership required);
    sanitized flat refs only (never members / private data / credentials). One
    paginated query per resource type; ordered by (name, id) for stable paging.
    - marketplaceOrganizations: listedOnMarketplace orgs.
    - marketplaceAgents: listed + visibility=PUBLIC agents.
    - marketplaceMemories: listed + public-readable memories.
    Drill into an org's public footprint via publicOrganization(ref:).
    """
    marketplaceOrganizations(limit: Int, offset: Int): MarketplaceResourcePage!
    marketplaceAgents(limit: Int, offset: Int): MarketplaceResourcePage!
    marketplaceMemories(limit: Int, offset: Int): MarketplaceResourcePage!
    """
    Invitation lookup (public to the slug holder). Returns only invite-page
    display fields; accepting the slug still performs its own authorization.
    """
    invitation(slug: String!): PublicInvitation
    """
    #1631 PR3: the caller's own passkey records, revoked ones included, newest first. Only the
    owner sees them: an App key or an impersonation session is refused. Registering and revoking are interactive
    ceremonies on the server-hosted pages, never GraphQL. Present only while passkey registration is enabled.
    """
    myPasskeys: [PasskeyCredential!]!
    "One action grant by ID - visible to the grantee or an admin of its org; null otherwise (no existence oracle)."
    principalGrant(ref: ID!): PrincipalGrant
    "Action grants. Default: the caller's own (self-audit is never gated). An org admin passing orgRef sees that org's grants, optionally narrowed by userRef."
    principalGrants(orgRef: String, userRef: String, limit: Int, offset: Int): PrincipalGrantsPage!
    "The owner limits of an organization or a person, one row per measure (hadron-server issue 5009). Give exactly one ref. An organization's: its ADMIN or OWNER. A person's: that person in their own session. A platform admin reads any, and so does the BILLING platform role in its own session (never an impersonated session, an App key or a run acting for its user; hadron-server issue 5114, hrn:node:hadronmemory.com:specs:cor:acl:150:06)."
    ownerLimits(orgRef: String, userRef: ID): [OwnerLimitUsage!]!
  }

  extend type Mutation {
    "Platform ADMIN/OWNER human only. Version-checked limits/mode edit, audit recorded; no counter reset (#1793)."
    setRateLimitPolicy(input: SetRateLimitPolicyInput!): RateLimitPolicy!
    """
    Start impersonating another member of orgRef (admin support/diagnostics).
    Caller must be a live ADMIN/OWNER of the org (platform ADMIN/OWNER is
    OWNER-equivalent), the target a live member, PEER-OR-BELOW (an org ADMIN
    may not impersonate an org OWNER), never self. Returns the audit session
    and a short-TTL token (returned exactly once) whose requests run
    READ-ONLY as the target. Org-scoped reads are restricted to this one org;
    personal/private memories and identity-based owner grants are excluded. Public-resource
    read gates remain applicable. Every mutation except
    stopImpersonation is rejected. Every request re-validates the session
    row, so stopping it (or demoting the admin) kills the token immediately.
    """
    startImpersonation(orgRef: String!, userRef: String!, reason: String): StartImpersonationResult!
    """
    Stop an impersonation session (writes endedAt; the audit row is never
    deleted). With an impersonation token, id may be omitted (ends the
    token's own session — the one mutation an impersonated context may
    call). With a normal token, id is required and the caller must be the
    session's admin, an org ADMIN/OWNER of its org, or a platform admin.
    Idempotent on an already-ended session.
    """
    stopImpersonation(id: ID): ImpersonationSession!
    "Grant a member extra management actions (org-ADMIN, interactive-only; design:grant-model). The grantee must be a live member of the org."
    createPrincipalGrant(orgRef: String!, userRef: String!, actions: [String!]!, expiresAt: String): PrincipalGrant!
    "Revoke an action grant (org-ADMIN, interactive-only; soft delete)."
    revokePrincipalGrant(ref: ID!): Boolean!
    "Set an owner's limits (hadron-server issue 5009). PLATFORM ADMIN, or the BILLING platform role in its own session (never an impersonated session, an App key or a run acting for its user; hadron-server issue 5114). Returns the owner's limits after the change."
    setOwnerLimits(input: SetOwnerLimitsInput!): [OwnerLimitUsage!]!
    "Delete an owner's limits, so the deployment default applies again (hadron-server issue 5009). PLATFORM ADMIN, or the BILLING platform role in its own session (never an impersonated session, an App key or a run acting for its user; hadron-server issue 5114). Returns the owner's limits after the change."
    clearOwnerLimits(input: ClearOwnerLimitsInput!): [OwnerLimitUsage!]!
    # User management
    """
    Update display name and handle. A supplied email must match the existing
    address (ignoring case and surrounding whitespace); it is not rewritten
    or cleared by this call.
    """
    updateMyProfile(name: String, handle: String, email: String): User!
    "Set a user's platform roles (platform ADMIN). BILLING stands alone: a list holding it with any other role is BAD_USER_INPUT (#5012)."
    updateUserRoles(userId: ID!, roles: [Role!]!): User!
    """
    Consolidate a duplicate account into a surviving user. Source-only
    identities and relationships move; duplicate role-bearing relationships
    preserve the strongest live entitlement. The source is soft-deleted.
    The source's API keys stay on the retired account: every live one is
    revoked inside the merge, and none moves to the surviving account, so
    issue the surviving account a fresh key if it needs one
    (hrn:node:hadronmemory.com:specs:cor:api:010:02).
    Requires platform administration, both accounts' consent proof, and an
    unbound user JWT; API keys, Apps, impersonation and session-bound callers
    cannot authorize a merge. The platform-role and missing-proof checks run
    before the credential-shape check. The resulting merge is global;
    organization administration does not authorize account consolidation. Both accounts must
    approve the exact ordered pair after fresh login, within 15 minutes.
    The proof is single-use, consumed atomically before transfers, and recorded
    with the merge. Invalid or missing proof refuses MERGE_CONSENT_REQUIRED.
    There is no administrator substitute or recovery path.

    Records the merge (#1715). User ids stored inside decisions and decision
    logs are never rewritten, since they are authenticated; readers follow
    them to the surviving account, so it is the asker or decider they name.

    Refused with MERGE_USER_IN_OPEN_ALARMS (extension alarmCount; never the
    alarms, tasks or Apps, which the caller may not be able to read) while
    either account is named in the owner chain of an unacknowledged agent-task
    alarm, whose sealed chain cannot follow a merge yet. Acknowledge
    the alarms, then merge. A source account with an unrevoked passkey refuses
    MERGE_SOURCE_HAS_PASSKEYS; revoke those passkeys before merging.
    """
    mergeUsers(input: MergeUsersInput!): User!
    "A platform admin using an unbound user JWT begins an exact ordered-pair, full-consolidation consent, valid for 15 minutes; API keys, Apps, impersonation and session-bound callers refuse FORBIDDEN. Returns its opaque proof once."
    beginMergeUsersConsent(source: String!, target: String!): UserMergeConsentRequest!
    "Each account approves with its own JWT from a verified login at or after consent creation (millisecond resolution). API keys, Apps, impersonation and any session-bound caller cannot approve. Source and target name the exact ordered pair. No admin substitute."
    approveMergeUsersConsent(proof: String!, source: String!, target: String!): Boolean!
    """
    Delete a user account (self-serve account deletion, Apple 5.1.1(v) /
    GDPR erasure posture). Requires a user credential (JWT or hdr_user key);
    App-key callers are rejected.

    Omitting userRef (or passing null) deletes the CALLER's own account
    (no role needed). A userRef that is supplied but empty after trimming
    is refused with BAD_USER_INPUT for every caller and deletes nothing
    (hrn:node:hadronmemory.com:specs:cor:aut:020:03).
    A platform ADMIN/OWNER may name another user; userRef accepts the
    user's ID, handle, or hrn:user:<handle> URN. Any other caller naming a
    target receives the same FORBIDDEN error whether or not that user
    exists (no user-enumeration oracle). Deleting another user also requires
    a reason of 1-500 Unicode code points after trimming (BAD_USER_INPUT
    otherwise); this check follows target authorization.

    Org memberships auto-resolve: an org where the target is the only
    active OWNER but which still has OTHER active members BLOCKS deletion
    (error code SOLE_ORG_OWNER, extensions.organizations lists the
    blockers - transfer ownership first, nothing is deleted); an org where
    the target is the ONLY active member is soft-deleted with the account;
    plain memberships are revoked.

    Owned data is hard-erased: personal/private and user-owned memories,
    user-owned Apps and Agents (with their standard delete cascades),
    sessions, OAuth/handoff codes, provider connections, grants, shares,
    subscriptions, widgets and user secrets; API keys are revoked. The
    User row itself is kept for audit/billing FK integrity but scrubbed
    (identity fields nulled, handle replaced with a random deleted-...
    value) and soft-deleted; a deleted account can no longer authenticate.
    """
    deleteUser(userRef: ID, reason: String): Boolean!
    # Organization management
    createOrganization(name: String!, urn: String!): Organization!
    """
    Update an Organization.

    Accepts the entity's ID or URN.
    """
    updateOrganization(
      ref: ID!
      name: String
      urn: String
      listedOnMarketplace: Boolean
      policy: JSON
    ): Organization!
    """
    Soft-delete an Organization.

    Accepts the entity's ID or URN.
    """
    deleteOrganization(ref: ID!): Boolean!
    """
    Link a GitHub App installation to an organization (org ADMIN or platform ADMIN).

    Accepts the entity's ID or URN.
    """
    linkGithubApp(orgRef: ID!, installationId: Int!): Organization!
    """
    Set GitHub App credentials for an organization (encrypted at rest).

    Accepts the entity's ID or URN.
    """
    updateOrgGithubApp(orgRef: ID!, appId: String!, privateKey: String!): Organization!
    """
    Remove all GitHub App config from an organization.

    Accepts the entity's ID or URN.
    """
    unlinkGithubApp(orgRef: ID!): Organization!
    """
    User invitations (org ADMIN or platform ADMIN).

    Accepts the entity's ID or URN.

    Limits (#2984): expiresInDays is a whole number from 1 to 10 and maxActivations from 2 to 1000; omitted or
    null means 10 days and two activations (Holger V49). 0, negatives, an explicit 1 for maxActivations and larger values are refused as BAD_USER_INPUT
    (hrn:node:hadronmemory.com:specs:cor:api:260:01), judged after the org-admin gate.
    """
    createUserInvitation(orgRef: ID!, memberRole: Role!, name: String, email: String, githubUsername: String, maxActivations: Int, expiresInDays: Int): UserInvitation!
    """
    Platform invite — no org association, just onboards a new user

    Limits (#2984): expiresInDays is a whole number from 1 to 10 and maxActivations from 2 to 1000; omitted or
    null means 10 days and two activations (Holger V49). 0, negatives, an explicit 1 for maxActivations and larger values are refused as BAD_USER_INPUT
    (hrn:node:hadronmemory.com:specs:cor:api:260:01).
    """
    inviteUser(name: String, email: String, githubUsername: String, maxActivations: Int, expiresInDays: Int): UserInvitation!
    """
    Accepts an invitation by its acceptance slug (not its id). Refusals are typed:
    NOT_FOUND for an unknown slug, an id supplied as the slug, or a revoked-by-removal
    invitation; UNAUTHENTICATED when signed out; BAD_USER_INPUT for an expired invitation or
    one whose issuer lost the authority to invite; CONFLICT when the invitation has reached
    its maximum uses or the caller already accepted it. A refusal changes nothing.
    """
    acceptInvitation(slug: String!): Boolean!
    # Organization membership (platform ADMIN or org OWNER/ADMIN).
    # #4142 (S6 chunk F): the deprecated orgId/userId aliases dropped; both
    # survivors resolve id / slug / URN (user: id / email / handle / URN).
    """
    orgRef and userRef accept what their argument descriptions list: an id, a slug or URN, and for a user also an email or handle. A user who is already a live member is refused with CONFLICT.
    """
    addOrgMember(
      "#764 — the organization as an id / slug / hrn:org:<slug> URN."
      orgRef: ID!
      "#764 — the user as an id / email / handle / hrn:user:<handle> URN."
      userRef: ID!
      role: Role!
    ): OrgMember!
    """
    orgRef and userRef accept what their argument descriptions list: an id, a slug or URN, and for a user also an email or handle. Refused with NOT_FOUND when the user is not a live member, and with CONFLICT when it would demote the organization's last live owner.
    """
    updateOrgMember(
      "#764 — the organization as an id / slug / hrn:org:<slug> URN."
      orgRef: ID!
      "#764 — the user as an id / email / handle / hrn:user:<handle> URN."
      userRef: ID!
      role: Role!
    ): OrgMember!
    """
    orgRef and userRef accept what their argument descriptions list: an id, a slug or URN, and for a user also an email or handle. Refused with NOT_FOUND when the user never held a membership, and with CONFLICT when it would remove the last live owner; removing an already-revoked member succeeds again.
    """
    removeOrgMember(
      "#764 — the organization as an id / slug / hrn:org:<slug> URN."
      orgRef: ID!
      "#764 — the user as an id / email / handle / hrn:user:<handle> URN."
      userRef: ID!
    ): Boolean!
    # Public mutations (no auth required)
    joinWaitingList(email: String!, requestedFeatures: String): Boolean!
    sendContactMessage(name: String!, email: String!, message: String!): Boolean!
    # Identity lifecycle — this mutation plus the session group below.
    """
    App Key callers only: vouch for a user, creating (or returning) the User
    this App knows by \`externalId\`. Managing that user's SESSIONS is the
    startAgentSession / endAgentSession pair below, not this call.
    The legacy email argument accepts only empty values; identity addresses
    are established through verified sign-in.
    """
    createAppUser(externalId: String!, handle: String, name: String, email: String): User!
  }
`;
