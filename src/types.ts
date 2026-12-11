export type TeamMode = 'pair' | 'full';
export type SeatType = 'permanent' | 'ephemeral';
export type RoleStatus = 'active' | 'standby' | 'retired' | 'merged';
export type DocScope = 'global' | 'project' | 'team';
export type DocKind = 'rules' | 'role' | 'decision' | 'knowledge' | 'overview' | 'other';

export type HandoffType =
  | '派活'
  | '待审'
  | '审查结果'
  | '讨论'
  | '回复'
  | '交接'
  | '接棒'
  | '合并'
  | '决策'
  | '规则更新'
  | '阻塞';

export type HandoffStatus = 'open' | 'acked' | 'resolved' | 'closed';
export type HandoffVerdict = 'pass' | 'changes_requested' | 'blocked';
export type BoardStatus = 'todo' | 'in_progress' | 'review' | 'done' | 'blocked';

export interface Actor {
  teamSlug?: string;
  roleKey?: string;
  threadId?: string;
  environmentId?: string;
  deviceLabel?: string;
  adminOverride?: boolean;
}

export interface GitRef {
  branch?: string;
  commit?: string;
  pushed?: boolean;
  dirtyNote?: string;
}

export interface ProjectRecord {
  slug: string;
  name: string;
  description: string;
  repoHint: string;
  defaultBranch: string;
  createdAt: string;
  updatedAt: string;
}

export interface TeamRecord {
  slug: string;
  name: string;
  mode: TeamMode;
  projectSlugs: string[];
  defaultBranch: string;
  description: string;
  status: 'active' | 'archived';
  createdAt: string;
  updatedAt: string;
}

export interface MemberBindingRecord {
  id: string;
  teamSlug: string;
  roleKey: string;
  environmentId: string;
  deviceLabel: string;
  threadId: string;
  threadLink: string;
  workspacePath: string;
  branch: string;
  workspaceStrategy: string;
  modelConfig: string;
  status: 'active' | 'retired';
  rotatedFromHandoffId: string | null;
  boundAt: string;
  retiredAt: string | null;
}

export interface TeamRoleRecord {
  teamSlug: string;
  roleKey: string;
  displayName: string;
  seatType: SeatType;
  writableScope: string;
  status: RoleStatus;
  replacedByRole: string | null;
  splitInto: string[];
  sponsoredBy: string | null;
  expiresAt: string | null;
  currentBinding: MemberBindingRecord | null;
  createdAt: string;
  updatedAt: string;
}

export interface DocRecord {
  id: string;
  uri: string;
  scope: DocScope;
  scopeKey: string;
  kind: DocKind;
  docKey: string;
  title: string;
  summary: string;
  content: string;
  version: number;
  sizeBytes: number;
  lineCount: number;
  updatedByRole: string;
  updatedByThreadId: string;
  createdAt: string;
  updatedAt: string;
}

export interface DocVersionRecord {
  docId: string;
  version: number;
  title: string;
  summary: string;
  content: string;
  updatedByRole: string;
  updatedByThreadId: string;
  createdAt: string;
}

export interface RuleAckRecord {
  docId: string;
  teamSlug: string;
  roleKey: string;
  threadId: string;
  ackedVersion: number;
  ackedAt: string;
}

export interface AssetRecord {
  id: string;
  uri: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  sha256: string;
  summary: string;
  projectSlug: string | null;
  teamSlug: string | null;
  handoffId: string | null;
  docId: string | null;
  uploadedByRole: string;
  uploadedByThreadId: string;
  createdAt: string;
}

export interface HandoffRecord {
  id: string;
  uri: string;
  chainId: string;
  parentId: string | null;
  round: number;
  type: HandoffType;
  status: HandoffStatus;
  verdict: HandoffVerdict | null;
  fromTeamSlug: string | null;
  fromRoleKey: string;
  fromThreadId: string;
  fromEnvironmentId: string;
  sponsoredBy: string | null;
  toTeamSlug: string;
  toRoleKey: string;
  toThreadId: string;
  toEnvironmentId: string;
  projectSlugs: string[];
  title: string;
  summary: string;
  body: string;
  sizeBytes: number;
  lineCount: number;
  gitRef: GitRef | null;
  refs: string[];
  assetIds: string[];
  resolutionNote: string;
  createdAt: string;
  updatedAt: string;
}

export interface HandoffChainMeta {
  rootId: string;
  rootTitle: string;
  rootType: HandoffType;
  rootCreatedAt: string;
  latestId: string;
  roundCount: number;
  maxRound: number;
  openCount: number;
  totalAssets: number;
  isCrossTeam: boolean;
}

export interface HandoffSummary {
  id: string;
  uri: string;
  chainId: string;
  parentId: string | null;
  round: number;
  type: HandoffType;
  status: HandoffStatus;
  verdict: HandoffVerdict | null;
  fromTeamSlug: string | null;
  fromRoleKey: string;
  fromThreadId: string;
  sponsoredBy: string | null;
  toTeamSlug: string;
  toRoleKey: string;
  toThreadId: string;
  projectSlugs: string[];
  title: string;
  summary: string;
  sizeBytes: number;
  lineCount: number;
  gitRef: GitRef | null;
  assetIds: string[];
  resolutionNote: string;
  createdAt: string;
  updatedAt: string;
  chainMeta?: HandoffChainMeta;
}

export interface ZombieCleanupItem {
  id: string;
  chainId: string;
  round: number;
  fromStatus: HandoffStatus;
  toStatus: 'resolved' | 'closed';
  headId: string;
  headStatus: HandoffStatus;
  reason: string;
}

export interface ZombieCleanupReport {
  dryRun: boolean;
  scannedChains: number;
  affectedCount: number;
  items: ZombieCleanupItem[];
}

export interface BoardItemRecord {
  id: string;
  teamSlug: string;
  title: string;
  status: BoardStatus;
  assigneeRole: string | null;
  priority: 'low' | 'normal' | 'high' | 'urgent';
  notes: string;
  relatedHandoffId: string | null;
  version: number;
  createdAt: string;
  updatedAt: string;
}

export interface FileClaimRecord {
  id: string;
  teamSlug: string;
  projectSlug: string;
  filePath: string;
  ownerRole: string;
  ownerThreadId: string;
  note: string;
  claimedAt: string;
}

export interface BranchLeaseRecord {
  projectSlug: string;
  branch: string;
  teamSlug: string;
  roleKey: string;
  environmentId: string;
  deviceLabel: string;
  workspacePath: string;
  threadId: string;
  headCommit: string;
  leasedAt: string;
  updatedAt: string;
}

export interface NotificationEnvelope {
  targetTeamSlug: string;
  targetRoleKey: string;
  resolvedFromRole?: string;
  environmentId: string | null;
  deviceLabel: string | null;
  threadId: string | null;
  threadLink: string | null;
  message: string;
  warning?: string;
}

export class HubError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: Record<string, unknown>;

  constructor(
    status: number,
    code: string,
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'HubError';
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function buildDocUri(scope: DocScope, scopeKey: string, docKey: string): string {
  const cleanDocKey = docKey.replace(/^\/+/, '');
  if (scope === 'global') {
    return `hub://doc/global/${cleanDocKey}`;
  }
  return `hub://doc/${scope}/${scopeKey}/${cleanDocKey}`;
}

export function buildTeamUri(teamSlug: string): string {
  return `hub://team/${teamSlug}`;
}

export function buildHandoffUri(id: string): string {
  return `hub://handoff/${id}`;
}

export function buildAssetUri(id: string): string {
  return `hub://asset/${id}`;
}

export type ParsedHubUri =
  | { kind: 'handoff'; id: string }
  | { kind: 'asset'; id: string }
  | { kind: 'team'; teamSlug: string }
  | { kind: 'doc'; scope: DocScope; scopeKey: string; docKey: string };

export function parseHubUri(raw: string): ParsedHubUri | null {
  const trimmed = raw.trim();
  if (/^H-\d+$/i.test(trimmed)) {
    return { kind: 'handoff', id: trimmed.toUpperCase() };
  }
  if (/^A-\d+$/i.test(trimmed)) {
    return { kind: 'asset', id: trimmed.toUpperCase() };
  }
  if (!trimmed.startsWith('hub://')) {
    return null;
  }
  const rest = trimmed.slice('hub://'.length);
  if (rest.startsWith('handoff/')) {
    return { kind: 'handoff', id: rest.slice('handoff/'.length).toUpperCase() };
  }
  if (rest.startsWith('asset/')) {
    return { kind: 'asset', id: rest.slice('asset/'.length).toUpperCase() };
  }
  if (rest.startsWith('team/')) {
    return { kind: 'team', teamSlug: rest.slice('team/'.length) };
  }
  if (rest.startsWith('doc/global/')) {
    return {
      kind: 'doc',
      scope: 'global',
      scopeKey: 'global',
      docKey: rest.slice('doc/global/'.length),
    };
  }
  if (rest.startsWith('doc/project/')) {
    const tail = rest.slice('doc/project/'.length);
    const idx = tail.indexOf('/');
    if (idx <= 0) return null;
    return {
      kind: 'doc',
      scope: 'project',
      scopeKey: tail.slice(0, idx),
      docKey: tail.slice(idx + 1),
    };
  }
  if (rest.startsWith('doc/team/')) {
    const tail = rest.slice('doc/team/'.length);
    // teamSlug can contain a slash like "acme-web/release-a", followed by known doc prefixes
    // such as /roles/, /knowledge/, /decisions/, /overview, etc.
    const markers = ['/roles/', '/knowledge/', '/decisions/', '/rules/', '/overview', '/other/'];
    for (const m of markers) {
      const idx = tail.indexOf(m);
      if (idx > 0) {
        return {
          kind: 'doc',
          scope: 'team',
          scopeKey: tail.slice(0, idx),
          docKey: tail.slice(idx + 1),
        };
      }
    }
    const lastIdx = tail.lastIndexOf('/');
    if (lastIdx <= 0) return null;
    return {
      kind: 'doc',
      scope: 'team',
      scopeKey: tail.slice(0, lastIdx),
      docKey: tail.slice(lastIdx + 1),
    };
  }
  return null;
}

export function normalizeSlug(value: string, allowSlash = false): string {
  const cleaned = value.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!cleaned) {
    throw new HubError(400, 'INVALID_SLUG', 'Slug cannot be empty');
  }
  const pattern = allowSlash ? /^[a-zA-Z0-9._/-]+$/ : /^[a-zA-Z0-9._-]+$/;
  if (!pattern.test(cleaned) || cleaned.includes('..')) {
    throw new HubError(400, 'INVALID_SLUG', `Invalid slug: ${value}`);
  }
  return cleaned;
}

export function nowIso(): string {
  return new Date().toISOString();
}
