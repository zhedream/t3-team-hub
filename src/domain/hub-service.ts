import crypto from 'node:crypto';
import type { Readable } from 'node:stream';
import type { DatabaseSync } from 'node:sqlite';
import { BlobStore } from '../db/blobs.js';
import { formatShortId, nextSequence, openHubDatabase } from '../db/schema.js';
import {
  buildAssetUri,
  buildDocUri,
  buildHandoffUri,
  buildTeamUri,
  HubError,
  normalizeSlug,
  nowIso,
  parseHubUri,
  type Actor,
  type AssetRecord,
  type BoardItemRecord,
  type BoardStatus,
  type BranchLeaseRecord,
  type DocKind,
  type DocRecord,
  type DocScope,
  type DocVersionRecord,
  type FileClaimRecord,
  type GitRef,
  type HandoffChainMeta,
  type HandoffRecord,
  type HandoffStatus,
  type HandoffSummary,
  type HandoffType,
  type HandoffVerdict,
  type MemberBindingRecord,
  type NotificationEnvelope,
  type ProjectRecord,
  type RoleStatus,
  type RuleAckRecord,
  type SeatType,
  type TeamMode,
  type TeamRecord,
  type TeamRoleRecord,
  type ZombieCleanupItem,
  type ZombieCleanupReport,
} from '../types.js';
import {
  assertCanAcquireBranchWriteLease,
  assertCanMutateBoardOrGovernance,
  assertCanWriteDoc,
  isGuestRole,
} from './permissions.js';
import {
  previewAssetSample,
  readMarkdownProgressive,
  type AssetPreviewResult,
  type ProgressiveReadOptions,
  type ProgressiveReadResult,
} from './progressive.js';

export const DEFAULT_MAX_UPLOAD_BYTES = 100 * 1024 * 1024; // 100MB

export interface SignedTransferPayload {
  action: 'download' | 'upload';
  assetId?: string;
  handoffId?: string;
  docId?: string;
  projectSlug?: string;
  teamSlug?: string;
  exp: number;
  nonce: string;
}

export class HubService {
  readonly db: DatabaseSync;
  readonly blobs: BlobStore;
  readonly signingSecret: string;
  readonly maxUploadBytes: number;

  constructor(opts: {
    dbPath: string;
    blobsDir: string;
    signingSecret: string;
    maxUploadBytes?: number;
  }) {
    this.db = openHubDatabase(opts.dbPath);
    this.blobs = new BlobStore(opts.blobsDir);
    this.signingSecret = opts.signingSecret;
    this.maxUploadBytes = opts.maxUploadBytes ?? DEFAULT_MAX_UPLOAD_BYTES;
  }

  close(): void {
    this.db.close();
  }

  private withTransaction<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const result = fn();
      this.db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // ignore rollback failure
      }
      throw err;
    }
  }

  private getRoleSeatType(teamSlug?: string, roleKey?: string): SeatType | undefined {
    if (!teamSlug || !roleKey) return undefined;
    const row = this.db
      .prepare('SELECT seat_type FROM team_roles WHERE team_slug = ? AND role_key = ?')
      .get(teamSlug, roleKey) as { seat_type: SeatType } | undefined;
    return row?.seat_type;
  }

  // ==================== HUB INFO ====================

  getHubInfo() {
    const projectCount = (this.db.prepare('SELECT COUNT(*) AS c FROM projects').get() as { c: number }).c;
    const activeTeamCount = (
      this.db.prepare("SELECT COUNT(*) AS c FROM teams WHERE status = 'active'").get() as { c: number }
    ).c;
    const docCount = (this.db.prepare('SELECT COUNT(*) AS c FROM docs').get() as { c: number }).c;
    const openHandoffCount = (
      this.db
        .prepare(
          `WITH latest AS (
             SELECT status,
                    ROW_NUMBER() OVER (PARTITION BY chain_id ORDER BY created_at DESC, round DESC, LENGTH(id) DESC, id DESC) AS rn
             FROM handoffs
           )
           SELECT COUNT(*) AS c FROM latest WHERE rn = 1 AND status IN ('open', 'acked')`,
        )
        .get() as { c: number }
    ).c;
    const totalHandoffCount = (this.db.prepare('SELECT COUNT(*) AS c FROM handoffs').get() as { c: number }).c;
    const totalChainCount = (
      this.db.prepare('SELECT COUNT(DISTINCT chain_id) AS c FROM handoffs').get() as { c: number }
    ).c;
    const assetCount = (this.db.prepare('SELECT COUNT(*) AS c FROM assets').get() as { c: number }).c;
    const leaseCount = (this.db.prepare('SELECT COUNT(*) AS c FROM branch_leases').get() as { c: number }).c;

    return {
      service: 't3-team-hub',
      version: '0.1.0',
      counts: {
        projects: projectCount,
        activeTeams: activeTeamCount,
        docs: docCount,
        openHandoffs: openHandoffCount,
        totalHandoffs: totalHandoffCount,
        totalChains: totalChainCount,
        assets: assetCount,
        branchLeases: leaseCount,
      },
      projects: this.listProjects(),
      teams: this.listTeams({ status: 'active' }),
    };
  }

  // ==================== PROJECTS ====================

  upsertProject(input: {
    slug: string;
    name?: string;
    description?: string;
    repoHint?: string;
    defaultBranch?: string;
  }): ProjectRecord {
    const slug = normalizeSlug(input.slug, false);
    const ts = nowIso();
    const existing = this.getProject(slug);
    if (existing) {
      const name = input.name ?? existing.name;
      const description = input.description ?? existing.description;
      const repoHint = input.repoHint ?? existing.repoHint;
      const defaultBranch = input.defaultBranch ?? existing.defaultBranch;
      this.db
        .prepare(
          `UPDATE projects SET name = ?, description = ?, repo_hint = ?, default_branch = ?, updated_at = ? WHERE slug = ?`,
        )
        .run(name, description, repoHint, defaultBranch, ts, slug);
      return this.getProject(slug)!;
    }

    this.db
      .prepare(
        `INSERT INTO projects (slug, name, description, repo_hint, default_branch, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        slug,
        input.name || slug,
        input.description || '',
        input.repoHint || '',
        input.defaultBranch || 'main',
        ts,
        ts,
      );
    return this.getProject(slug)!;
  }

  getProject(slug: string): ProjectRecord | null {
    const row = this.db.prepare('SELECT * FROM projects WHERE slug = ?').get(slug) as
      | Record<string, string>
      | undefined;
    return row ? this.mapProject(row) : null;
  }

  listProjects(): ProjectRecord[] {
    const rows = this.db.prepare('SELECT * FROM projects ORDER BY updated_at DESC, slug ASC').all() as Array<
      Record<string, string>
    >;
    return rows.map((r) => this.mapProject(r));
  }

  private mapProject(r: Record<string, string>): ProjectRecord {
    return {
      slug: r.slug!,
      name: r.name!,
      description: r.description ?? '',
      repoHint: r.repo_hint ?? '',
      defaultBranch: r.default_branch ?? 'main',
      createdAt: r.created_at!,
      updatedAt: r.updated_at!,
    };
  }

  // ==================== TEAMS & ROLES ====================

  upsertTeam(input: {
    slug: string;
    name?: string;
    mode?: TeamMode;
    projectSlugs?: string[];
    defaultBranch?: string;
    description?: string;
    status?: 'active' | 'archived';
  }): TeamRecord {
    const slug = normalizeSlug(input.slug, true);
    const ts = nowIso();
    const existing = this.getTeam(slug);
    const projectSlugs = (input.projectSlugs ?? existing?.projectSlugs ?? []).map((p) =>
      normalizeSlug(p, false),
    );

    // Ensure referenced projects exist
    for (const pSlug of projectSlugs) {
      if (!this.getProject(pSlug)) {
        this.upsertProject({ slug: pSlug });
      }
    }

    if (existing) {
      this.db
        .prepare(
          `UPDATE teams SET name = ?, mode = ?, project_slugs_json = ?, default_branch = ?, description = ?, status = ?, updated_at = ?
           WHERE slug = ?`,
        )
        .run(
          input.name ?? existing.name,
          input.mode ?? existing.mode,
          JSON.stringify(projectSlugs),
          input.defaultBranch ?? existing.defaultBranch,
          input.description ?? existing.description,
          input.status ?? existing.status,
          ts,
          slug,
        );
      return this.getTeam(slug)!;
    }

    this.db
      .prepare(
        `INSERT INTO teams (slug, name, mode, project_slugs_json, default_branch, description, status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        slug,
        input.name || slug,
        input.mode || 'pair',
        JSON.stringify(projectSlugs),
        input.defaultBranch || '',
        input.description || '',
        input.status || 'active',
        ts,
        ts,
      );
    return this.getTeam(slug)!;
  }

  getTeam(slug: string): TeamRecord | null {
    const row = this.db.prepare('SELECT * FROM teams WHERE slug = ?').get(slug) as
      | Record<string, string>
      | undefined;
    return row ? this.mapTeam(row) : null;
  }

  listTeams(filter: { projectSlug?: string; status?: 'active' | 'archived' | 'all' } = {}): TeamRecord[] {
    const rows = this.db.prepare('SELECT * FROM teams ORDER BY updated_at DESC, slug ASC').all() as Array<
      Record<string, string>
    >;
    return rows
      .map((r) => this.mapTeam(r))
      .filter((t) => {
        if (filter.status && filter.status !== 'all' && t.status !== filter.status) return false;
        if (filter.projectSlug && !t.projectSlugs.includes(filter.projectSlug)) return false;
        return true;
      });
  }

  private mapTeam(r: Record<string, string>): TeamRecord {
    return {
      slug: r.slug!,
      name: r.name!,
      mode: (r.mode as TeamMode) || 'pair',
      projectSlugs: JSON.parse(r.project_slugs_json || '[]') as string[],
      defaultBranch: r.default_branch ?? '',
      description: r.description ?? '',
      status: (r.status as 'active' | 'archived') || 'active',
      createdAt: r.created_at!,
      updatedAt: r.updated_at!,
    };
  }

  private mapBinding(r: Record<string, unknown>): MemberBindingRecord {
    return {
      id: String(r.id),
      teamSlug: String(r.team_slug),
      roleKey: String(r.role_key),
      environmentId: String(r.environment_id ?? ''),
      deviceLabel: String(r.device_label ?? ''),
      threadId: String(r.thread_id ?? ''),
      threadLink: String(r.thread_link ?? ''),
      workspacePath: String(r.workspace_path ?? ''),
      branch: String(r.branch ?? ''),
      workspaceStrategy: String(r.workspace_strategy ?? ''),
      modelConfig: String(r.model_config ?? ''),
      status: (r.status as 'active' | 'retired') || 'active',
      rotatedFromHandoffId: (r.rotated_from_handoff_id as string | null) ?? null,
      boundAt: String(r.bound_at),
      retiredAt: (r.retired_at as string | null) ?? null,
    };
  }

  getTeamRoles(teamSlug: string): TeamRoleRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM team_roles WHERE team_slug = ? ORDER BY seat_type ASC, created_at ASC')
      .all(teamSlug) as Array<Record<string, unknown>>;
    const bindingsStmt = this.db.prepare('SELECT * FROM member_bindings WHERE id = ?');
    return rows.map((r) => {
      const bindingId = r.current_binding_id as string | null;
      const bRow = bindingId
        ? (bindingsStmt.get(bindingId) as Record<string, unknown> | undefined)
        : undefined;
      return {
        teamSlug: String(r.team_slug),
        roleKey: String(r.role_key),
        displayName: String(r.display_name),
        seatType: (r.seat_type as SeatType) || 'permanent',
        writableScope: String(r.writable_scope ?? ''),
        status: (r.status as RoleStatus) || 'active',
        replacedByRole: (r.replaced_by_role as string | null) ?? null,
        splitInto: JSON.parse(String(r.split_into_json || '[]')) as string[],
        sponsoredBy: (r.sponsored_by as string | null) ?? null,
        expiresAt: (r.expires_at as string | null) ?? null,
        currentBinding: bRow ? this.mapBinding(bRow) : null,
        createdAt: String(r.created_at),
        updatedAt: String(r.updated_at),
      };
    });
  }

  getBindingHistory(teamSlug: string, roleKey?: string): MemberBindingRecord[] {
    const rows = roleKey
      ? (this.db
          .prepare(
            'SELECT * FROM member_bindings WHERE team_slug = ? AND role_key = ? ORDER BY bound_at DESC',
          )
          .all(teamSlug, roleKey) as Array<Record<string, unknown>>)
      : (this.db
          .prepare('SELECT * FROM member_bindings WHERE team_slug = ? ORDER BY bound_at DESC')
          .all(teamSlug) as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapBinding(r));
  }

  getTeamDetail(teamSlug: string) {
    const team = this.getTeam(teamSlug);
    if (!team) {
      throw new HubError(404, 'TEAM_NOT_FOUND', `Team not found: ${teamSlug}`);
    }
    const roles = this.getTeamRoles(teamSlug);
    const permanentRoles = roles.filter((r) => r.seatType === 'permanent' && r.status !== 'retired' && r.status !== 'merged');
    const ephemeralRoles = roles.filter((r) => r.seatType === 'ephemeral' && r.status !== 'retired' && r.status !== 'merged');
    const archivedRoles = roles.filter((r) => r.status === 'retired' || r.status === 'merged');

    const docs = this.listDocs({ scope: 'team', scopeKey: teamSlug });
    const projectDocs = team.projectSlugs.flatMap((p) => this.listDocs({ scope: 'project', scopeKey: p }));
    const globalDocs = this.listDocs({ scope: 'global' });

    const openHandoffs = this.listHandoffs({ teamSlug, status: ['open', 'acked'], groupByChain: true, limit: 30 });
    const board = this.getBoard(teamSlug);
    const leases = this.listBranchLeases().filter(
      (l) => l.teamSlug === teamSlug || team.projectSlugs.includes(l.projectSlug),
    );
    const ruleAcks = this.listRuleAcks(teamSlug);

    return {
      uri: buildTeamUri(teamSlug),
      team,
      permanentRoles,
      ephemeralRoles,
      archivedRoles,
      branchLeases: leases,
      docs: {
        team: docs,
        project: projectDocs,
        global: globalDocs,
      },
      ruleAcks,
      openHandoffs,
      board,
    };
  }

  upsertMember(input: {
    teamSlug: string;
    roleKey: string;
    displayName?: string;
    seatType?: SeatType;
    writableScope?: string;
    status?: RoleStatus;
    sponsoredBy?: string;
    expiresAt?: string;
    binding?: {
      environmentId?: string;
      deviceLabel?: string;
      threadId?: string;
      threadLink?: string;
      workspacePath?: string;
      branch?: string;
      workspaceStrategy?: string;
      modelConfig?: string;
    };
    acquireBranchLease?: {
      projectSlug?: string;
      branch?: string;
      headCommit?: string;
      takeover?: boolean;
    };
    actor?: Actor;
  }): { role: TeamRoleRecord; branchLease?: BranchLeaseRecord } {
    const teamSlug = normalizeSlug(input.teamSlug, true);
    const roleKey = normalizeSlug(input.roleKey, false);
    const team = this.getTeam(teamSlug);
    if (!team) {
      throw new HubError(404, 'TEAM_NOT_FOUND', `Team not found: ${teamSlug}`);
    }

    const actorSeatType = this.getRoleSeatType(input.actor?.teamSlug, input.actor?.roleKey);
    if (input.seatType !== 'ephemeral') {
      assertCanMutateBoardOrGovernance(input.actor, actorSeatType, '变更正式团队成员');
    }

    const ts = nowIso();
    let acquiredLease: BranchLeaseRecord | undefined;

    this.withTransaction(() => {
      const existing = this.db
        .prepare('SELECT * FROM team_roles WHERE team_slug = ? AND role_key = ?')
        .get(teamSlug, roleKey) as Record<string, unknown> | undefined;

      const seatType: SeatType = input.seatType ?? (existing?.seat_type as SeatType) ?? 'permanent';
      const displayName = input.displayName ?? (existing?.display_name as string) ?? roleKey;
      const writableScope = input.writableScope ?? (existing?.writable_scope as string) ?? '';
      const status: RoleStatus = input.status ?? (existing?.status as RoleStatus) ?? 'active';
      const sponsoredBy = input.sponsoredBy ?? (existing?.sponsored_by as string | null) ?? null;
      const expiresAt = input.expiresAt ?? (existing?.expires_at as string | null) ?? null;

      if (!existing) {
        this.db
          .prepare(
            `INSERT INTO team_roles (
              team_slug, role_key, display_name, seat_type, writable_scope, status,
              replaced_by_role, split_into_json, sponsored_by, expires_at, current_binding_id, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, NULL, '[]', ?, ?, NULL, ?, ?)`,
          )
          .run(teamSlug, roleKey, displayName, seatType, writableScope, status, sponsoredBy, expiresAt, ts, ts);
      } else {
        this.db
          .prepare(
            `UPDATE team_roles
             SET display_name = ?, seat_type = ?, writable_scope = ?, status = ?, sponsored_by = ?, expires_at = ?, updated_at = ?
             WHERE team_slug = ? AND role_key = ?`,
          )
          .run(displayName, seatType, writableScope, status, sponsoredBy, expiresAt, ts, teamSlug, roleKey);
      }

      if (input.binding) {
        const curBindingId = existing?.current_binding_id as string | null | undefined;
        const curBinding = curBindingId
          ? (this.db.prepare('SELECT * FROM member_bindings WHERE id = ?').get(curBindingId) as
              | Record<string, unknown>
              | undefined)
          : undefined;

        const sameThread =
          curBinding &&
          input.binding.threadId &&
          curBinding.thread_id === input.binding.threadId &&
          (!input.binding.environmentId || curBinding.environment_id === input.binding.environmentId);

        if (sameThread && curBindingId) {
          this.db
            .prepare(
              `UPDATE member_bindings
               SET environment_id = ?, device_label = ?, thread_link = ?, workspace_path = ?,
                   branch = ?, workspace_strategy = ?, model_config = ?, status = 'active'
               WHERE id = ?`,
            )
            .run(
              input.binding.environmentId ?? String(curBinding.environment_id ?? ''),
              input.binding.deviceLabel ?? String(curBinding.device_label ?? ''),
              input.binding.threadLink ?? String(curBinding.thread_link ?? ''),
              input.binding.workspacePath ?? String(curBinding.workspace_path ?? ''),
              input.binding.branch ?? String(curBinding.branch ?? ''),
              input.binding.workspaceStrategy ?? String(curBinding.workspace_strategy ?? ''),
              input.binding.modelConfig ?? String(curBinding.model_config ?? ''),
              curBindingId,
            );
        } else {
          if (curBindingId) {
            this.db
              .prepare("UPDATE member_bindings SET status = 'retired', retired_at = ? WHERE id = ?")
              .run(ts, curBindingId);
          }
          const newId = `bind_${crypto.randomUUID().slice(0, 12)}`;
          this.db
            .prepare(
              `INSERT INTO member_bindings (
                id, team_slug, role_key, environment_id, device_label, thread_id, thread_link,
                workspace_path, branch, workspace_strategy, model_config, status, rotated_from_handoff_id, bound_at, retired_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, NULL)`,
            )
            .run(
              newId,
              teamSlug,
              roleKey,
              input.binding.environmentId || '',
              input.binding.deviceLabel || '',
              input.binding.threadId || '',
              input.binding.threadLink || '',
              input.binding.workspacePath || '',
              input.binding.branch || team.defaultBranch || '',
              input.binding.workspaceStrategy || '',
              input.binding.modelConfig || '',
              ts,
            );
          this.db
            .prepare('UPDATE team_roles SET current_binding_id = ?, updated_at = ? WHERE team_slug = ? AND role_key = ?')
            .run(newId, ts, teamSlug, roleKey);
        }
      }

      if (input.acquireBranchLease) {
        const leaseProject = input.acquireBranchLease.projectSlug ?? team.projectSlugs[0];
        const leaseBranch =
          input.acquireBranchLease.branch ?? input.binding?.branch ?? team.defaultBranch;
        if (leaseProject && leaseBranch) {
          acquiredLease = this.acquireBranchLeaseInternal({
            projectSlug: leaseProject,
            branch: leaseBranch,
            teamSlug,
            roleKey,
            seatType,
            environmentId: input.binding?.environmentId || '',
            deviceLabel: input.binding?.deviceLabel || '',
            workspacePath: input.binding?.workspacePath || '',
            threadId: input.binding?.threadId || '',
            headCommit: input.acquireBranchLease.headCommit || '',
            takeover: input.acquireBranchLease.takeover ?? false,
            actor: input.actor ?? { teamSlug, roleKey },
          });
        }
      }
    });

    const role = this.getTeamRoles(teamSlug).find((r) => r.roleKey === roleKey)!;
    return { role, branchLease: acquiredLease };
  }

  rotateMember(input: {
    teamSlug: string;
    roleKey: string;
    mode?: 'rotate' | 'takeover';
    handoffId?: string;
    newBinding: {
      environmentId: string;
      deviceLabel?: string;
      threadId: string;
      threadLink?: string;
      workspacePath?: string;
      branch?: string;
      workspaceStrategy?: string;
      modelConfig?: string;
    };
    headCommit?: string;
    projectSlug?: string;
    actor?: Actor;
  }): {
    role: TeamRoleRecord;
    previousBinding: MemberBindingRecord | null;
    newBinding: MemberBindingRecord;
    branchLease?: BranchLeaseRecord;
    openHandoffsInherited: number;
    notifications: NotificationEnvelope[];
  } {
    const teamSlug = normalizeSlug(input.teamSlug, true);
    const roleKey = normalizeSlug(input.roleKey, false);
    const team = this.getTeam(teamSlug);
    if (!team) {
      throw new HubError(404, 'TEAM_NOT_FOUND', `Team not found: ${teamSlug}`);
    }

    const existingRole = this.getTeamRoles(teamSlug).find((r) => r.roleKey === roleKey);
    if (!existingRole) {
      throw new HubError(404, 'ROLE_NOT_FOUND', `Role "${roleKey}" not found in team "${teamSlug}"`);
    }
    if (existingRole.status === 'merged') {
      throw new HubError(
        409,
        'ROLE_MERGED',
        `Role "${roleKey}" has already been merged into "${existingRole.replacedByRole}". Rotate the target role instead.`,
      );
    }

    const ts = nowIso();
    const previousBinding = existingRole.currentBinding;
    const newBindingId = `bind_${crypto.randomUUID().slice(0, 12)}`;
    let updatedLease: BranchLeaseRecord | undefined;

    this.withTransaction(() => {
      if (previousBinding) {
        this.db
          .prepare("UPDATE member_bindings SET status = 'retired', retired_at = ? WHERE id = ?")
          .run(ts, previousBinding.id);
      }

      const branch = input.newBinding.branch ?? previousBinding?.branch ?? team.defaultBranch ?? '';
      this.db
        .prepare(
          `INSERT INTO member_bindings (
            id, team_slug, role_key, environment_id, device_label, thread_id, thread_link,
            workspace_path, branch, workspace_strategy, model_config, status, rotated_from_handoff_id, bound_at, retired_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, NULL)`,
        )
        .run(
          newBindingId,
          teamSlug,
          roleKey,
          input.newBinding.environmentId,
          input.newBinding.deviceLabel || '',
          input.newBinding.threadId,
          input.newBinding.threadLink || '',
          input.newBinding.workspacePath || '',
          branch,
          input.newBinding.workspaceStrategy || previousBinding?.workspaceStrategy || '',
          input.newBinding.modelConfig || '',
          input.handoffId || null,
          ts,
        );

      this.db
        .prepare(
          `UPDATE team_roles SET current_binding_id = ?, status = 'active', updated_at = ?
           WHERE team_slug = ? AND role_key = ?`,
        )
        .run(newBindingId, ts, teamSlug, roleKey);

      // Update file claims thread pointer for the same logical role
      this.db
        .prepare('UPDATE file_claims SET owner_thread_id = ? WHERE team_slug = ? AND owner_role = ?')
        .run(input.newBinding.threadId, teamSlug, roleKey);

      // Transfer branch write lease if the old role held one (or if branch specified on a writer role)
      const leaseProject = input.projectSlug ?? team.projectSlugs[0];
      if (leaseProject && branch) {
        const existingLease = this.getBranchLease(leaseProject, branch);
        const heldBySameRole =
          existingLease && existingLease.teamSlug === teamSlug && existingLease.roleKey === roleKey;
        if (heldBySameRole || input.headCommit) {
          if (existingRole.seatType === 'permanent' && !['assistant', 'reviewer', 'observer'].includes(roleKey)) {
            updatedLease = this.acquireBranchLeaseInternal({
              projectSlug: leaseProject,
              branch,
              teamSlug,
              roleKey,
              seatType: existingRole.seatType,
              environmentId: input.newBinding.environmentId,
              deviceLabel: input.newBinding.deviceLabel || '',
              workspacePath: input.newBinding.workspacePath || '',
              threadId: input.newBinding.threadId,
              headCommit: input.headCommit || existingLease?.headCommit || '',
              takeover: heldBySameRole || input.mode === 'takeover',
              actor: { teamSlug, roleKey, adminOverride: true },
            });
          }
        }
      }
    });

    const updatedRole = this.getTeamRoles(teamSlug).find((r) => r.roleKey === roleKey)!;
    const openHandoffsInherited = (
      this.db
        .prepare(
          `WITH latest AS (
             SELECT to_team_slug, to_role_key, status,
                    ROW_NUMBER() OVER (PARTITION BY chain_id ORDER BY created_at DESC, round DESC, LENGTH(id) DESC, id DESC) AS rn
             FROM handoffs
           )
           SELECT COUNT(*) AS c FROM latest WHERE rn = 1 AND to_team_slug = ? AND to_role_key = ? AND status IN ('open', 'acked')`,
        )
        .get(teamSlug, roleKey) as { c: number }
    ).c;

    // Build ready-to-send [换班] notifications for teammates
    const teammates = this.getTeamRoles(teamSlug).filter(
      (r) => r.roleKey !== roleKey && r.status === 'active' && r.currentBinding?.threadId,
    );
    const refUri = input.handoffId ? buildHandoffUri(input.handoffId) : buildTeamUri(teamSlug);
    const devHint = input.newBinding.deviceLabel ? `（${input.newBinding.deviceLabel}）` : '';
    const notifications: NotificationEnvelope[] = teammates.map((mate) => ({
      targetTeamSlug: teamSlug,
      targetRoleKey: mate.roleKey,
      environmentId: mate.currentBinding?.environmentId || null,
      deviceLabel: mate.currentBinding?.deviceLabel || null,
      threadId: mate.currentBinding?.threadId || null,
      threadLink: mate.currentBinding?.threadLink || null,
      message: `[换班] ${roleKey} 已切换至新会话${devHint}，后续通知自动路由至新会话 → ${refUri}`,
    }));

    return {
      role: updatedRole,
      previousBinding,
      newBinding: updatedRole.currentBinding!,
      branchLease: updatedLease,
      openHandoffsInherited,
      notifications,
    };
  }

  restructureRoles(input: {
    teamSlug: string;
    action: 'merge' | 'split';
    sourceRoles: string[];
    targetRoles: Array<{
      roleKey: string;
      displayName?: string;
      writableScope?: string;
      binding?: {
        environmentId?: string;
        deviceLabel?: string;
        threadId?: string;
        threadLink?: string;
        workspacePath?: string;
        branch?: string;
        modelConfig?: string;
      };
    }>;
    reassignments?: Record<string, string>; // handoffId or boardItemId -> targetRoleKey (for split)
    summary?: string;
    body?: string;
    actor?: Actor;
  }) {
    const teamSlug = normalizeSlug(input.teamSlug, true);
    const team = this.getTeam(teamSlug);
    if (!team) {
      throw new HubError(404, 'TEAM_NOT_FOUND', `Team not found: ${teamSlug}`);
    }
    const actorSeatType = this.getRoleSeatType(input.actor?.teamSlug, input.actor?.roleKey);
    assertCanMutateBoardOrGovernance(input.actor, actorSeatType, '重组团队角色');

    const sourceRoles = input.sourceRoles.map((r) => normalizeSlug(r, false));
    if (sourceRoles.length === 0 || input.targetRoles.length === 0) {
      throw new HubError(400, 'INVALID_RESTRUCTURE', 'sourceRoles and targetRoles cannot be empty');
    }
    if (input.action === 'merge' && input.targetRoles.length !== 1) {
      throw new HubError(400, 'INVALID_MERGE', 'Merge action requires exactly 1 targetRole');
    }
    if (input.action === 'split' && sourceRoles.length !== 1) {
      throw new HubError(400, 'INVALID_SPLIT', 'Split action requires exactly 1 sourceRole');
    }

    const ts = nowIso();
    let migratedHandoffs = 0;
    let migratedBoardItems = 0;
    let migratedClaims = 0;
    let migratedLeases = 0;

    const targetKeys = input.targetRoles.map((t) => normalizeSlug(t.roleKey, false));

    this.withTransaction(() => {
      // Ensure all target roles exist and are active
      for (const target of input.targetRoles) {
        const tKey = normalizeSlug(target.roleKey, false);
        const exists = this.db
          .prepare('SELECT role_key FROM team_roles WHERE team_slug = ? AND role_key = ?')
          .get(teamSlug, tKey);
        if (!exists) {
          this.db
            .prepare(
              `INSERT INTO team_roles (
                team_slug, role_key, display_name, seat_type, writable_scope, status,
                replaced_by_role, split_into_json, sponsored_by, expires_at, current_binding_id, created_at, updated_at
              ) VALUES (?, ?, ?, 'permanent', ?, 'active', NULL, '[]', NULL, NULL, NULL, ?, ?)`,
            )
            .run(teamSlug, tKey, target.displayName || tKey, target.writableScope || '', ts, ts);
        } else {
          this.db
            .prepare(
              `UPDATE team_roles SET display_name = COALESCE(?, display_name), writable_scope = COALESCE(?, writable_scope),
               status = 'active', replaced_by_role = NULL, updated_at = ? WHERE team_slug = ? AND role_key = ?`,
            )
            .run(target.displayName ?? null, target.writableScope ?? null, ts, teamSlug, tKey);
        }

        if (target.binding) {
          const newBindId = `bind_${crypto.randomUUID().slice(0, 12)}`;
          this.db
            .prepare(
              `INSERT INTO member_bindings (
                id, team_slug, role_key, environment_id, device_label, thread_id, thread_link,
                workspace_path, branch, workspace_strategy, model_config, status, rotated_from_handoff_id, bound_at, retired_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, 'active', NULL, ?, NULL)`,
            )
            .run(
              newBindId,
              teamSlug,
              tKey,
              target.binding.environmentId || '',
              target.binding.deviceLabel || '',
              target.binding.threadId || '',
              target.binding.threadLink || '',
              target.binding.workspacePath || '',
              target.binding.branch || team.defaultBranch || '',
              target.binding.modelConfig || '',
              ts,
            );
          this.db
            .prepare('UPDATE team_roles SET current_binding_id = ?, updated_at = ? WHERE team_slug = ? AND role_key = ?')
            .run(newBindId, ts, teamSlug, tKey);
        }
      }

      if (input.action === 'merge') {
        const mergedTarget = targetKeys[0]!;
        for (const src of sourceRoles) {
          if (src === mergedTarget) continue;
          // Retire source binding
          this.db
            .prepare("UPDATE member_bindings SET status = 'retired', retired_at = ? WHERE team_slug = ? AND role_key = ? AND status = 'active'")
            .run(ts, teamSlug, src);
          // Mark source role merged
          this.db
            .prepare(
              `UPDATE team_roles SET status = 'merged', replaced_by_role = ?, current_binding_id = NULL, updated_at = ?
               WHERE team_slug = ? AND role_key = ?`,
            )
            .run(mergedTarget, ts, teamSlug, src);

          const hRes = this.db
            .prepare(
              `UPDATE handoffs SET to_role_key = ?, updated_at = ?
               WHERE id IN (
                 WITH latest AS (
                   SELECT id, to_team_slug, to_role_key, status,
                          ROW_NUMBER() OVER (PARTITION BY chain_id ORDER BY created_at DESC, round DESC, LENGTH(id) DESC, id DESC) AS rn
                   FROM handoffs
                 )
                 SELECT id FROM latest WHERE rn = 1 AND to_team_slug = ? AND to_role_key = ? AND status IN ('open', 'acked')
               )`,
            )
            .run(mergedTarget, ts, teamSlug, src);
          migratedHandoffs += Number(hRes.changes);

          const bRes = this.db
            .prepare(
              "UPDATE board_items SET assignee_role = ?, version = version + 1, updated_at = ? WHERE team_slug = ? AND assignee_role = ? AND status != 'done'",
            )
            .run(mergedTarget, ts, teamSlug, src);
          migratedBoardItems += Number(bRes.changes);

          const cRes = this.db
            .prepare('UPDATE file_claims SET owner_role = ? WHERE team_slug = ? AND owner_role = ?')
            .run(mergedTarget, teamSlug, src);
          migratedClaims += Number(cRes.changes);

          const lRes = this.db
            .prepare('UPDATE branch_leases SET role_key = ?, updated_at = ? WHERE team_slug = ? AND role_key = ?')
            .run(mergedTarget, ts, teamSlug, src);
          migratedLeases += Number(lRes.changes);
        }
      } else {
        // split
        const src = sourceRoles[0]!;
        this.db
          .prepare("UPDATE member_bindings SET status = 'retired', retired_at = ? WHERE team_slug = ? AND role_key = ? AND status = 'active'")
          .run(ts, teamSlug, src);
        this.db
          .prepare(
            `UPDATE team_roles SET status = 'retired', split_into_json = ?, current_binding_id = NULL, updated_at = ?
             WHERE team_slug = ? AND role_key = ?`,
          )
          .run(JSON.stringify(targetKeys), ts, teamSlug, src);

        if (input.reassignments) {
          for (const [itemId, destRole] of Object.entries(input.reassignments)) {
            const cleanDest = normalizeSlug(destRole, false);
            if (itemId.toUpperCase().startsWith('H-')) {
              const r = this.db
                .prepare("UPDATE handoffs SET to_role_key = ?, updated_at = ? WHERE id = ? AND to_team_slug = ? AND status IN ('open', 'acked')")
                .run(cleanDest, ts, itemId.toUpperCase(), teamSlug);
              migratedHandoffs += Number(r.changes);
            } else {
              const r = this.db
                .prepare("UPDATE board_items SET assignee_role = ?, version = version + 1, updated_at = ? WHERE id = ? AND team_slug = ?")
                .run(cleanDest, ts, itemId, teamSlug);
              migratedBoardItems += Number(r.changes);
            }
          }
        }
      }
    });

    const summary =
      input.summary ||
      (input.action === 'merge'
        ? `角色合并：${sourceRoles.join(' + ')} → ${targetKeys[0]}（移交 ${migratedHandoffs} 单 / ${migratedBoardItems} 任务 / ${migratedClaims} 文件锁）`
        : `角色拆分：${sourceRoles[0]} → ${targetKeys.join(' + ')}`);

    const body =
      input.body ||
      `# ${summary}\n\n- **操作**：${input.action}\n- **原角色**：${sourceRoles.join(', ')}\n- **目标角色**：${targetKeys.join(', ')}\n- **移交统计**：未闭环交接单 ${migratedHandoffs} 条、看板任务 ${migratedBoardItems} 条、文件认领 ${migratedClaims} 条、分支写租约 ${migratedLeases} 条\n`;

    const handoffRes = this.createHandoff({
      type: input.action === 'merge' ? '合并' : '交接',
      fromTeamSlug: teamSlug,
      fromRoleKey: input.actor?.roleKey || 'manager',
      toTeamSlug: teamSlug,
      toRoleKey: targetKeys[0]!,
      title: summary,
      summary,
      body,
      actor: { ...input.actor, adminOverride: true },
    });

    return {
      action: input.action,
      sourceRoles,
      targetRoles: targetKeys,
      migrated: {
        handoffs: migratedHandoffs,
        boardItems: migratedBoardItems,
        fileClaims: migratedClaims,
        branchLeases: migratedLeases,
      },
      handoff: handoffRes.handoff,
      notification: handoffRes.notification,
    };
  }

  retireRole(teamSlug: string, roleKey: string, actor?: Actor): TeamRoleRecord {
    const cleanTeam = normalizeSlug(teamSlug, true);
    const cleanRole = normalizeSlug(roleKey, false);
    const role = this.getTeamRoles(cleanTeam).find((r) => r.roleKey === cleanRole);
    if (!role) {
      throw new HubError(404, 'ROLE_NOT_FOUND', `Role "${cleanRole}" not found in team "${cleanTeam}"`);
    }
    if (role.seatType === 'permanent') {
      const actorSeatType = this.getRoleSeatType(actor?.teamSlug, actor?.roleKey);
      assertCanMutateBoardOrGovernance(actor, actorSeatType, '归档正式岗位');
    }
    const ts = nowIso();
    this.withTransaction(() => {
      this.db
        .prepare("UPDATE member_bindings SET status = 'retired', retired_at = ? WHERE team_slug = ? AND role_key = ? AND status = 'active'")
        .run(ts, cleanTeam, cleanRole);
      this.db
        .prepare("UPDATE team_roles SET status = 'retired', current_binding_id = NULL, updated_at = ? WHERE team_slug = ? AND role_key = ?")
        .run(ts, cleanTeam, cleanRole);
    });
    return this.getTeamRoles(cleanTeam).find((r) => r.roleKey === cleanRole)!;
  }

  // ==================== DOCS & RULE ACKS ====================

  listDocs(filter: { scope?: DocScope; scopeKey?: string; kind?: DocKind } = {}) {
    const clauses: string[] = [];
    const args: Array<string> = [];
    if (filter.scope) {
      clauses.push('scope = ?');
      args.push(filter.scope);
    }
    if (filter.scopeKey) {
      clauses.push('scope_key = ?');
      args.push(filter.scopeKey);
    }
    if (filter.kind) {
      clauses.push('kind = ?');
      args.push(filter.kind);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `SELECT id, uri, scope, scope_key, kind, doc_key, title, summary, version, size_bytes, line_count,
                updated_by_role, updated_by_thread_id, created_at, updated_at
         FROM docs ${where} ORDER BY scope ASC, doc_key ASC`,
      )
      .all(...args) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      uri: String(r.uri),
      scope: r.scope as DocScope,
      scopeKey: String(r.scope_key),
      kind: r.kind as DocKind,
      docKey: String(r.doc_key),
      title: String(r.title),
      summary: String(r.summary ?? ''),
      version: Number(r.version),
      sizeBytes: Number(r.size_bytes),
      lineCount: Number(r.line_count),
      updatedByRole: String(r.updated_by_role ?? ''),
      updatedByThreadId: String(r.updated_by_thread_id ?? ''),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  private getRawDoc(scope: DocScope, scopeKey: string, docKey: string): DocRecord | null {
    const cleanKey = docKey.replace(/^\/+/, '');
    const row = this.db
      .prepare('SELECT * FROM docs WHERE scope = ? AND scope_key = ? AND doc_key = ?')
      .get(scope, scopeKey, cleanKey) as Record<string, unknown> | undefined;
    return row ? this.mapDoc(row) : null;
  }

  private getRawDocById(docId: string): DocRecord | null {
    const row = this.db.prepare('SELECT * FROM docs WHERE id = ?').get(docId) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapDoc(row) : null;
  }

  private mapDoc(r: Record<string, unknown>): DocRecord {
    return {
      id: String(r.id),
      uri: String(r.uri),
      scope: r.scope as DocScope,
      scopeKey: String(r.scope_key),
      kind: r.kind as DocKind,
      docKey: String(r.doc_key),
      title: String(r.title),
      summary: String(r.summary ?? ''),
      content: String(r.content ?? ''),
      version: Number(r.version),
      sizeBytes: Number(r.size_bytes),
      lineCount: Number(r.line_count),
      updatedByRole: String(r.updated_by_role ?? ''),
      updatedByThreadId: String(r.updated_by_thread_id ?? ''),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  getDoc(
    selector: {
      uri?: string;
      docId?: string;
      scope?: DocScope;
      scopeKey?: string;
      docKey?: string;
      inheritGlobal?: boolean;
    },
    readOpts: ProgressiveReadOptions = {},
  ): {
    doc: Omit<DocRecord, 'content'>;
    inheritedFromGlobal: boolean;
    globalTemplateVersion?: number;
    view: ProgressiveReadResult;
    assets: AssetRecord[];
  } {
    let doc: DocRecord | null = null;
    let scope = selector.scope;
    let scopeKey = selector.scopeKey;
    let docKey = selector.docKey;

    if (selector.docId) {
      doc = this.getRawDocById(selector.docId);
    } else if (selector.uri) {
      const parsed = parseHubUri(selector.uri);
      if (!parsed || parsed.kind !== 'doc') {
        throw new HubError(400, 'INVALID_DOC_URI', `Invalid doc URI: ${selector.uri}`);
      }
      scope = parsed.scope;
      scopeKey = parsed.scopeKey;
      docKey = parsed.docKey;
    }

    let inheritedFromGlobal = false;
    let globalTemplateVersion: number | undefined;
    let effectiveContent = '';

    if (!doc && scope && docKey) {
      const cleanScopeKey = scope === 'global' ? 'global' : scopeKey || '';
      doc = this.getRawDoc(scope, cleanScopeKey, docKey);

      if (scope === 'team' && (selector.inheritGlobal ?? true)) {
        const globalDoc = this.getRawDoc('global', 'global', docKey);
        if (globalDoc) {
          globalTemplateVersion = globalDoc.version;
          if (!doc) {
            doc = globalDoc;
            inheritedFromGlobal = true;
            effectiveContent = globalDoc.content;
          } else {
            effectiveContent = `${globalDoc.content.trimEnd()}\n\n---\n\n<!-- Team Override (${cleanScopeKey}) -->\n\n${doc.content}`;
            inheritedFromGlobal = true;
          }
        }
      }
    }

    if (!doc) {
      throw new HubError(
        404,
        'DOC_NOT_FOUND',
        `Document not found: ${selector.uri || selector.docId || `${scope}/${scopeKey}/${docKey}`}`,
      );
    }

    const contentToRead = effectiveContent || doc.content;
    const view = readMarkdownProgressive(contentToRead, readOpts);
    const assets = this.listAssets({ docId: doc.id });
    const { content: _omit, ...docMeta } = doc;

    return {
      doc: docMeta,
      inheritedFromGlobal,
      globalTemplateVersion,
      view,
      assets,
    };
  }

  getDocRawContent(selector: { uri?: string; docId?: string }): { doc: DocRecord } {
    let doc: DocRecord | null = null;
    if (selector.docId) {
      doc = this.getRawDocById(selector.docId);
    } else if (selector.uri) {
      const parsed = parseHubUri(selector.uri);
      if (!parsed || parsed.kind !== 'doc') {
        throw new HubError(400, 'INVALID_DOC_URI', `Invalid doc URI: ${selector.uri}`);
      }
      doc = this.getRawDoc(parsed.scope, parsed.scopeKey, parsed.docKey);
    }
    if (!doc) {
      throw new HubError(404, 'DOC_NOT_FOUND', 'Document not found');
    }
    return { doc };
  }

  getDocVersions(docId: string): DocVersionRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM doc_versions WHERE doc_id = ? ORDER BY version DESC')
      .all(docId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      docId: String(r.doc_id),
      version: Number(r.version),
      title: String(r.title),
      summary: String(r.summary ?? ''),
      content: String(r.content ?? ''),
      updatedByRole: String(r.updated_by_role ?? ''),
      updatedByThreadId: String(r.updated_by_thread_id ?? ''),
      createdAt: String(r.created_at),
    }));
  }

  putDoc(input: {
    scope: DocScope;
    scopeKey?: string;
    kind?: DocKind;
    docKey: string;
    title?: string;
    summary?: string;
    content: string;
    expectedVersion?: number;
    actor?: Actor;
  }): { doc: DocRecord; created: boolean } {
    const scope = input.scope;
    const scopeKey =
      scope === 'global'
        ? 'global'
        : normalizeSlug(input.scopeKey || '', scope === 'team');
    const docKey = normalizeSlug(input.docKey, true);
    const kind: DocKind =
      input.kind ??
      (docKey.startsWith('rules/')
        ? 'rules'
        : docKey.startsWith('roles/')
          ? 'role'
          : docKey.startsWith('decisions')
            ? 'decision'
            : docKey.startsWith('knowledge/')
              ? 'knowledge'
              : docKey === 'overview'
                ? 'overview'
                : 'other');

    const actorSeatType = this.getRoleSeatType(input.actor?.teamSlug, input.actor?.roleKey);
    assertCanWriteDoc({
      actor: input.actor,
      seatType: actorSeatType,
      scope,
      kind,
      docKey,
    });

    if (scope === 'project' && !this.getProject(scopeKey)) {
      this.upsertProject({ slug: scopeKey });
    }
    if (scope === 'team' && !this.getTeam(scopeKey)) {
      throw new HubError(404, 'TEAM_NOT_FOUND', `Team not found: ${scopeKey}`);
    }

    const ts = nowIso();
    const uri = buildDocUri(scope, scopeKey, docKey);
    const sizeBytes = Buffer.byteLength(input.content, 'utf8');
    const lineCount = input.content === '' ? 0 : input.content.split(/\r?\n/).length;
    const updatedByRole = input.actor?.roleKey || 'system';
    const updatedByThreadId = input.actor?.threadId || '';
    const projectSlugsForFts =
      scope === 'project'
        ? JSON.stringify([scopeKey])
        : scope === 'team'
          ? JSON.stringify(this.getTeam(scopeKey)?.projectSlugs ?? [])
          : '[]';

    let created = false;
    let docId = '';

    this.withTransaction(() => {
      const existing = this.getRawDoc(scope, scopeKey, docKey);
      if (existing) {
        if (input.expectedVersion !== undefined && input.expectedVersion !== existing.version) {
          throw new HubError(
            409,
            'VERSION_CONFLICT',
            `Document ${uri} version conflict: expected v${input.expectedVersion}, actual v${existing.version}. Please re-read before updating.`,
            {
              uri,
              expectedVersion: input.expectedVersion,
              currentVersion: existing.version,
              updatedByRole: existing.updatedByRole,
              updatedAt: existing.updatedAt,
            },
          );
        }
        const nextVersion = existing.version + 1;
        docId = existing.id;
        const title = input.title ?? existing.title;
        const summary = input.summary ?? existing.summary;

        this.db
          .prepare(
            `UPDATE docs SET kind = ?, title = ?, summary = ?, content = ?, version = ?,
             size_bytes = ?, line_count = ?, updated_by_role = ?, updated_by_thread_id = ?, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            kind,
            title,
            summary,
            input.content,
            nextVersion,
            sizeBytes,
            lineCount,
            updatedByRole,
            updatedByThreadId,
            ts,
            docId,
          );

        this.db
          .prepare(
            `INSERT INTO doc_versions (doc_id, version, title, summary, content, updated_by_role, updated_by_thread_id, created_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(docId, nextVersion, title, summary, input.content, updatedByRole, updatedByThreadId, ts);

        this.syncFts('doc', docId, uri, projectSlugsForFts, scope === 'team' ? scopeKey : scope, title, summary, input.content);
      } else {
        if (input.expectedVersion !== undefined && input.expectedVersion !== 0) {
          throw new HubError(
            409,
            'VERSION_CONFLICT',
            `Document ${uri} does not exist yet (expected v${input.expectedVersion}).`,
          );
        }
        created = true;
        docId = `doc_${crypto.randomUUID().slice(0, 12)}`;
        const title = input.title || docKey;
        const summary = input.summary || '';

        this.db
          .prepare(
            `INSERT INTO docs (
              id, uri, scope, scope_key, kind, doc_key, title, summary, content,
              version, size_bytes, line_count, updated_by_role, updated_by_thread_id, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)`,
          )
          .run(
            docId,
            uri,
            scope,
            scopeKey,
            kind,
            docKey,
            title,
            summary,
            input.content,
            sizeBytes,
            lineCount,
            updatedByRole,
            updatedByThreadId,
            ts,
            ts,
          );

        this.db
          .prepare(
            `INSERT INTO doc_versions (doc_id, version, title, summary, content, updated_by_role, updated_by_thread_id, created_at)
             VALUES (?, 1, ?, ?, ?, ?, ?, ?)`,
          )
          .run(docId, title, summary, input.content, updatedByRole, updatedByThreadId, ts);

        this.syncFts('doc', docId, uri, projectSlugsForFts, scope === 'team' ? scopeKey : scope, title, summary, input.content);
      }
    });

    return { doc: this.getRawDocById(docId)!, created };
  }

  ackRule(input: {
    uri?: string;
    docId?: string;
    teamSlug: string;
    roleKey: string;
    threadId?: string;
    version?: number;
  }): RuleAckRecord {
    const resolved = this.getDocRawContent({ uri: input.uri, docId: input.docId });
    const ackedVersion = input.version ?? resolved.doc.version;
    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO rule_acks (doc_id, team_slug, role_key, thread_id, acked_version, acked_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(doc_id, team_slug, role_key)
         DO UPDATE SET thread_id = excluded.thread_id, acked_version = excluded.acked_version, acked_at = excluded.acked_at`,
      )
      .run(resolved.doc.id, input.teamSlug, input.roleKey, input.threadId || '', ackedVersion, ts);

    return {
      docId: resolved.doc.id,
      teamSlug: input.teamSlug,
      roleKey: input.roleKey,
      threadId: input.threadId || '',
      ackedVersion,
      ackedAt: ts,
    };
  }

  listRuleAcks(teamSlug: string): Array<RuleAckRecord & { docUri: string; currentVersion: number; stale: boolean }> {
    const rows = this.db
      .prepare(
        `SELECT a.*, d.uri AS doc_uri, d.version AS current_version
         FROM rule_acks a JOIN docs d ON a.doc_id = d.id
         WHERE a.team_slug = ? ORDER BY a.acked_at DESC`,
      )
      .all(teamSlug) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      docId: String(r.doc_id),
      teamSlug: String(r.team_slug),
      roleKey: String(r.role_key),
      threadId: String(r.thread_id ?? ''),
      ackedVersion: Number(r.acked_version),
      ackedAt: String(r.acked_at),
      docUri: String(r.doc_uri),
      currentVersion: Number(r.current_version),
      stale: Number(r.acked_version) < Number(r.current_version),
    }));
  }

  // ==================== HANDOFFS ====================

  private resolveTargetRole(
    teamSlug: string,
    requestedRoleKey: string,
  ): { role: TeamRoleRecord | null; resolvedRoleKey: string; redirectedFrom?: string } {
    const roles = this.getTeamRoles(teamSlug);
    const byKey = new Map(roles.map((r) => [r.roleKey, r]));
    let curKey = requestedRoleKey;
    let redirectedFrom: string | undefined;
    const visited = new Set<string>();

    while (byKey.has(curKey) && !visited.has(curKey)) {
      visited.add(curKey);
      const r = byKey.get(curKey)!;
      if (r.status === 'merged' && r.replacedByRole) {
        if (!redirectedFrom) redirectedFrom = curKey;
        curKey = r.replacedByRole;
        continue;
      }
      return { role: r, resolvedRoleKey: curKey, redirectedFrom };
    }
    return { role: byKey.get(curKey) ?? null, resolvedRoleKey: curKey, redirectedFrom };
  }

  createHandoff(input: {
    type: HandoffType;
    fromTeamSlug?: string;
    fromRoleKey?: string;
    fromThreadId?: string;
    fromEnvironmentId?: string;
    sponsoredBy?: string;
    toTeamSlug: string;
    toRoleKey: string;
    parentId?: string;
    verdict?: HandoffVerdict;
    projectSlugs?: string[];
    title?: string;
    summary: string;
    body: string;
    gitRef?: GitRef;
    refs?: string[];
    assetIds?: string[];
    actor?: Actor;
  }): { handoff: HandoffRecord; notification: NotificationEnvelope; autoResolvedIds: string[] } {
    const toTeamSlug = normalizeSlug(input.toTeamSlug, true);
    const toTeam = this.getTeam(toTeamSlug);
    if (!toTeam) {
      throw new HubError(404, 'TEAM_NOT_FOUND', `Target team not found: ${toTeamSlug}`);
    }

    const fromTeamSlug = input.fromTeamSlug ? normalizeSlug(input.fromTeamSlug, true) : input.actor?.teamSlug || null;
    const fromRoleKey = input.fromRoleKey || input.actor?.roleKey || 'guest:anonymous';

    // Validate guest / ephemeral sender is allowed (always allowed to submit handoffs!)
    const fromRoleRecord =
      fromTeamSlug && !isGuestRole(fromRoleKey)
        ? this.getTeamRoles(fromTeamSlug).find((r) => r.roleKey === fromRoleKey)
        : undefined;

    const resolvedTarget = this.resolveTargetRole(toTeamSlug, normalizeSlug(input.toRoleKey, false));
    const finalToRoleKey = resolvedTarget.resolvedRoleKey;

    const projectSet = new Set<string>([...(input.projectSlugs ?? []), ...toTeam.projectSlugs]);
    if (fromTeamSlug) {
      const fromTeam = this.getTeam(fromTeamSlug);
      if (fromTeam) {
        for (const p of fromTeam.projectSlugs) projectSet.add(p);
      }
    }
    const projectSlugs = Array.from(projectSet);

    let chainId = '';
    let round = 1;
    let parentId: string | null = null;
    if (input.parentId) {
      const cleanParentId = input.parentId.replace(/^hub:\/\/handoff\//i, '').toUpperCase();
      const parent = this.getRawHandoff(cleanParentId);
      if (!parent) {
        throw new HubError(404, 'PARENT_HANDOFF_NOT_FOUND', `Parent handoff not found: ${input.parentId}`);
      }
      parentId = parent.id;
      chainId = parent.chainId;
      round = parent.round + 1;
    }

    const ts = nowIso();
    const sizeBytes = Buffer.byteLength(input.body, 'utf8');
    const lineCount = input.body === '' ? 0 : input.body.split(/\r?\n/).length;
    const fromThreadId =
      input.fromThreadId || input.actor?.threadId || fromRoleRecord?.currentBinding?.threadId || '';
    const fromEnvironmentId =
      input.fromEnvironmentId || input.actor?.environmentId || fromRoleRecord?.currentBinding?.environmentId || '';
    const toThreadId = resolvedTarget.role?.currentBinding?.threadId || '';
    const toEnvironmentId = resolvedTarget.role?.currentBinding?.environmentId || '';
    const title = input.title || input.summary.slice(0, 80);
    const assetIds = (input.assetIds ?? []).map((a) => a.replace(/^hub:\/\/asset\//i, '').toUpperCase());

    let handoffId = '';
    const autoResolvedIds: string[] = [];
    this.withTransaction(() => {
      const seq = nextSequence(this.db, 'handoff_seq');
      handoffId = formatShortId('H', seq);
      const uri = buildHandoffUri(handoffId);
      if (!chainId) chainId = handoffId;

      this.db
        .prepare(
          `INSERT INTO handoffs (
            id, uri, chain_id, parent_id, round, type, status, verdict,
            from_team_slug, from_role_key, from_thread_id, from_environment_id, sponsored_by,
            to_team_slug, to_role_key, to_thread_id, to_environment_id,
            project_slugs_json, title, summary, body, size_bytes, line_count,
            git_ref_json, refs_json, asset_ids_json, resolution_note, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, '', ?, ?)`,
        )
        .run(
          handoffId,
          uri,
          chainId,
          parentId,
          round,
          input.type,
          input.verdict || null,
          fromTeamSlug,
          fromRoleKey,
          fromThreadId,
          fromEnvironmentId,
          input.sponsoredBy || fromRoleRecord?.sponsoredBy || null,
          toTeamSlug,
          finalToRoleKey,
          toThreadId,
          toEnvironmentId,
          JSON.stringify(projectSlugs),
          title,
          input.summary,
          input.body,
          sizeBytes,
          lineCount,
          input.gitRef ? JSON.stringify(input.gitRef) : null,
          JSON.stringify(input.refs ?? []),
          JSON.stringify(assetIds),
          ts,
          ts,
        );

      // Chain state machine: continuing a chain automatically advances strict ancestors (parent -> root)
      // that are still open/acked to resolved, without touching parallel active sibling branches.
      if (parentId) {
        const chainRows = this.db
          .prepare('SELECT id, parent_id, status, resolution_note FROM handoffs WHERE chain_id = ?')
          .all(chainId) as Array<{
          id: string;
          parent_id: string | null;
          status: HandoffStatus;
          resolution_note: string;
        }>;
        const byId = new Map(chainRows.map((r) => [r.id, r]));
        const advanceNote = `已由 ${handoffId} 续接`;
        const updStmt = this.db.prepare(
          `UPDATE handoffs SET status = 'resolved', resolution_note = ?, updated_at = ? WHERE id = ?`,
        );
        const visited = new Set<string>([handoffId]);
        let cursor: string | null = parentId;
        while (cursor && !visited.has(cursor)) {
          visited.add(cursor);
          const node = byId.get(cursor);
          if (!node) break;
          if (node.status === 'open' || node.status === 'acked') {
            const nextNote = appendResolutionNote(node.resolution_note || '', advanceNote);
            updStmt.run(nextNote, ts, node.id);
            autoResolvedIds.push(node.id);
          }
          cursor = node.parent_id;
        }
      }

      for (const aId of assetIds) {
        this.db
          .prepare('UPDATE assets SET handoff_id = COALESCE(handoff_id, ?) WHERE id = ?')
          .run(handoffId, aId);
      }

      this.syncFts(
        'handoff',
        handoffId,
        uri,
        JSON.stringify(projectSlugs),
        toTeamSlug,
        title,
        input.summary,
        input.body,
      );
    });

    const handoff = this.getRawHandoff(handoffId)!;
    const binding = resolvedTarget.role?.currentBinding ?? null;
    const oneLineSummary = input.summary.replace(/\r?\n/g, ' ').trim();
    const assetHint = assetIds.length > 0 ? `（含 ${assetIds.length} 个附件）` : '';

    const warningParts: string[] = [];
    if (resolvedTarget.redirectedFrom) {
      warningParts.push(`目标角色 ${resolvedTarget.redirectedFrom} 已合并至 ${finalToRoleKey}，已自动重定向`);
    }
    if (!binding || !binding.threadId) {
      warningParts.push(`目标岗位 ${toTeamSlug}/${finalToRoleKey} 尚未绑定活跃会话 threadId`);
    }
    if (resolvedTarget.role?.status === 'retired') {
      warningParts.push(
        `目标岗位 ${finalToRoleKey} 已退休${resolvedTarget.role.splitInto.length > 0 ? `（拆分至 ${resolvedTarget.role.splitInto.join(', ')}）` : ''}`,
      );
    }

    const notification: NotificationEnvelope = {
      targetTeamSlug: toTeamSlug,
      targetRoleKey: finalToRoleKey,
      resolvedFromRole: resolvedTarget.redirectedFrom,
      environmentId: binding?.environmentId || null,
      deviceLabel: binding?.deviceLabel || null,
      threadId: binding?.threadId || null,
      threadLink: binding?.threadLink || null,
      message: `[${input.type}] ${oneLineSummary}${assetHint} → ${handoff.uri}`,
      warning: warningParts.length > 0 ? warningParts.join('；') : undefined,
    };

    return { handoff, notification, autoResolvedIds };
  }

  private getRawHandoff(id: string): HandoffRecord | null {
    const clean = id.replace(/^hub:\/\/handoff\//i, '').toUpperCase();
    const row = this.db.prepare('SELECT * FROM handoffs WHERE id = ?').get(clean) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapHandoff(row) : null;
  }

  private mapHandoff(r: Record<string, unknown>): HandoffRecord {
    return {
      id: String(r.id),
      uri: String(r.uri),
      chainId: String(r.chain_id),
      parentId: (r.parent_id as string | null) ?? null,
      round: Number(r.round),
      type: r.type as HandoffType,
      status: r.status as HandoffStatus,
      verdict: (r.verdict as HandoffVerdict | null) ?? null,
      fromTeamSlug: (r.from_team_slug as string | null) ?? null,
      fromRoleKey: String(r.from_role_key),
      fromThreadId: String(r.from_thread_id ?? ''),
      fromEnvironmentId: String(r.from_environment_id ?? ''),
      sponsoredBy: (r.sponsored_by as string | null) ?? null,
      toTeamSlug: String(r.to_team_slug),
      toRoleKey: String(r.to_role_key),
      toThreadId: String(r.to_thread_id ?? ''),
      toEnvironmentId: String(r.to_environment_id ?? ''),
      projectSlugs: JSON.parse(String(r.project_slugs_json || '[]')) as string[],
      title: String(r.title),
      summary: String(r.summary),
      body: String(r.body),
      sizeBytes: Number(r.size_bytes),
      lineCount: Number(r.line_count),
      gitRef: r.git_ref_json ? (JSON.parse(String(r.git_ref_json)) as GitRef) : null,
      refs: JSON.parse(String(r.refs_json || '[]')) as string[],
      assetIds: JSON.parse(String(r.asset_ids_json || '[]')) as string[],
      resolutionNote: String(r.resolution_note ?? ''),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  private mapHandoffSummary(r: Record<string, unknown>): HandoffSummary {
    return {
      id: String(r.id),
      uri: String(r.uri),
      chainId: String(r.chain_id),
      parentId: (r.parent_id as string | null) ?? null,
      round: Number(r.round),
      type: r.type as HandoffType,
      status: r.status as HandoffStatus,
      verdict: (r.verdict as HandoffVerdict | null) ?? null,
      fromTeamSlug: (r.from_team_slug as string | null) ?? null,
      fromRoleKey: String(r.from_role_key),
      fromThreadId: String(r.from_thread_id ?? ''),
      sponsoredBy: (r.sponsored_by as string | null) ?? null,
      toTeamSlug: String(r.to_team_slug),
      toRoleKey: String(r.to_role_key),
      toThreadId: String(r.to_thread_id ?? ''),
      projectSlugs: JSON.parse(String(r.project_slugs_json || '[]')) as string[],
      title: String(r.title),
      summary: String(r.summary),
      sizeBytes: Number(r.size_bytes),
      lineCount: Number(r.line_count),
      gitRef: r.git_ref_json ? (JSON.parse(String(r.git_ref_json)) as GitRef) : null,
      assetIds: JSON.parse(String(r.asset_ids_json || '[]')) as string[],
      resolutionNote: String(r.resolution_note ?? ''),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }

  listHandoffs(filter: {
    teamSlug?: string;
    projectSlug?: string;
    fromRoleKey?: string;
    toRoleKey?: string;
    chainId?: string;
    type?: HandoffType;
    status?: HandoffStatus | HandoffStatus[];
    since?: string;
    until?: string;
    groupByChain?: boolean;
    limit?: number;
  } = {}): HandoffSummary[] {
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const statusList = filter.status
      ? Array.isArray(filter.status)
        ? filter.status
        : [filter.status]
      : undefined;

    if (filter.groupByChain) {
      const chainClause = filter.chainId ? 'WHERE chain_id = ?' : '';
      const chainArgs = filter.chainId ? [filter.chainId.toUpperCase()] : [];
      const rows = this.db
        .prepare(
          `SELECT id, uri, chain_id, parent_id, round, type, status, verdict,
                  from_team_slug, from_role_key, from_thread_id, sponsored_by,
                  to_team_slug, to_role_key, to_thread_id, project_slugs_json,
                  title, summary, size_bytes, line_count, git_ref_json, asset_ids_json,
                  resolution_note, created_at, updated_at
           FROM handoffs ${chainClause}
           ORDER BY created_at ASC, round ASC, LENGTH(id) ASC, id ASC`,
        )
        .all(...chainArgs) as Array<Record<string, unknown>>;

      const groups = new Map<string, HandoffSummary[]>();
      for (const r of rows) {
        const item = this.mapHandoffSummary(r);
        const list = groups.get(item.chainId);
        if (list) list.push(item);
        else groups.set(item.chainId, [item]);
      }

      const aggregated: HandoffSummary[] = [];
      for (const items of groups.values()) {
        // items are already sorted ascending by (createdAt, round, id.length, id)
        const head = items[items.length - 1]!;
        const root = items
          .slice()
          .sort((a, b) => a.round - b.round || compareHandoffProgress(a, b))[0]!;

        if (statusList && !statusList.includes(head.status)) continue;
        if (filter.teamSlug && !items.some((h) => h.toTeamSlug === filter.teamSlug || h.fromTeamSlug === filter.teamSlug)) {
          continue;
        }
        if (filter.projectSlug && !items.some((h) => h.projectSlugs.includes(filter.projectSlug!))) {
          continue;
        }
        if (filter.type && !items.some((h) => h.type === filter.type)) continue;
        if (filter.fromRoleKey && head.fromRoleKey !== filter.fromRoleKey) continue;
        if (filter.toRoleKey && head.toRoleKey !== filter.toRoleKey) continue;
        if (filter.since && head.createdAt < filter.since) continue;
        if (filter.until && head.createdAt > filter.until) continue;

        const maxRound = items.reduce((m, h) => Math.max(m, h.round), 1);
        const openCount = items.filter((h) => h.status === 'open' || h.status === 'acked').length;
        const assetSet = new Set<string>();
        const projectSet = new Set<string>();
        let isCrossTeam = false;
        for (const h of items) {
          for (const a of h.assetIds) assetSet.add(a);
          for (const p of h.projectSlugs) projectSet.add(p);
          if (h.fromTeamSlug && h.fromTeamSlug !== h.toTeamSlug) isCrossTeam = true;
        }

        const chainMeta: HandoffChainMeta = {
          rootId: root.id,
          rootTitle: root.title,
          rootType: root.type,
          rootCreatedAt: root.createdAt,
          latestId: head.id,
          roundCount: items.length,
          maxRound,
          openCount,
          totalAssets: assetSet.size,
          isCrossTeam,
        };

        aggregated.push({
          ...head,
          projectSlugs: Array.from(projectSet),
          chainMeta,
        });
      }

      aggregated.sort((a, b) => compareHandoffProgress(b, a));
      return aggregated.slice(0, limit);
    }

    const clauses: string[] = [];
    const args: Array<string | number> = [];

    if (filter.teamSlug) {
      clauses.push('(to_team_slug = ? OR from_team_slug = ?)');
      args.push(filter.teamSlug, filter.teamSlug);
    }
    if (filter.fromRoleKey) {
      clauses.push('from_role_key = ?');
      args.push(filter.fromRoleKey);
    }
    if (filter.toRoleKey) {
      clauses.push('to_role_key = ?');
      args.push(filter.toRoleKey);
    }
    if (filter.chainId) {
      clauses.push('chain_id = ?');
      args.push(filter.chainId.toUpperCase());
    }
    if (filter.type) {
      clauses.push('type = ?');
      args.push(filter.type);
    }
    if (statusList && statusList.length > 0) {
      clauses.push(`status IN (${statusList.map(() => '?').join(', ')})`);
      args.push(...statusList);
    }
    if (filter.since) {
      clauses.push('created_at >= ?');
      args.push(filter.since);
    }
    if (filter.until) {
      clauses.push('created_at <= ?');
      args.push(filter.until);
    }

    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db
      .prepare(
        `SELECT id, uri, chain_id, parent_id, round, type, status, verdict,
                from_team_slug, from_role_key, from_thread_id, sponsored_by,
                to_team_slug, to_role_key, to_thread_id, project_slugs_json,
                title, summary, size_bytes, line_count, git_ref_json, asset_ids_json,
                resolution_note, created_at, updated_at
         FROM handoffs ${where} ORDER BY created_at DESC, round DESC, LENGTH(id) DESC, id DESC LIMIT ?`,
      )
      .all(...args, filter.projectSlug ? 500 : limit) as Array<Record<string, unknown>>;

    return rows
      .map((r) => this.mapHandoffSummary(r))
      .filter((h) => !filter.projectSlug || h.projectSlugs.includes(filter.projectSlug))
      .slice(0, limit);
  }

  private getAssetsForHandoff(h: { id: string; assetIds: string[] }): AssetRecord[] {
    const assets = this.listAssets({ handoffId: h.id });
    const extraAssets = h.assetIds
      .filter((id) => !assets.some((a) => a.id === id))
      .map((id) => this.getAsset(id))
      .filter((a): a is AssetRecord => a !== null);
    return [...assets, ...extraAssets];
  }

  getHandoff(
    idOrUri: string,
    opts: ProgressiveReadOptions & { includeChain?: boolean; includeChainBodies?: boolean } = {},
  ) {
    const h = this.getRawHandoff(idOrUri);
    if (!h) {
      throw new HubError(404, 'HANDOFF_NOT_FOUND', `Handoff not found: ${idOrUri}`);
    }
    const view = readMarkdownProgressive(h.body, opts);
    const allAssets = this.getAssetsForHandoff(h);

    let chain: Array<HandoffSummary & { body?: string; refs?: string[]; assets?: AssetRecord[] }> | undefined;
    if (opts.includeChain) {
      if (opts.includeChainBodies) {
        const rawRows = this.db
          .prepare(
            `SELECT * FROM handoffs WHERE chain_id = ?
             ORDER BY created_at ASC, round ASC, LENGTH(id) ASC, id ASC LIMIT 100`,
          )
          .all(h.chainId) as Array<Record<string, unknown>>;
        chain = rawRows.map((r) => {
          const rec = this.mapHandoff(r);
          return {
            ...rec,
            assets: this.getAssetsForHandoff(rec),
          };
        });
      } else {
        chain = this.listHandoffs({ chainId: h.chainId, limit: 100 }).sort((a, b) =>
          compareHandoffProgress(a, b),
        );
      }
    }

    const { body: _omit, ...meta } = h;
    return {
      handoff: meta,
      view,
      assets: allAssets,
      chain,
    };
  }

  getHandoffRaw(idOrUri: string): HandoffRecord {
    const h = this.getRawHandoff(idOrUri);
    if (!h) {
      throw new HubError(404, 'HANDOFF_NOT_FOUND', `Handoff not found: ${idOrUri}`);
    }
    return h;
  }

  private canActorUpdateHandoffRow(
    actor: Actor | undefined,
    row: { fromRoleKey: string; toRoleKey: string },
  ): boolean {
    if (!actor || actor.adminOverride || !actor.roleKey) return true;
    const roleLower = actor.roleKey.toLowerCase();
    if (['lead', 'manager', 'admin', 'system'].includes(roleLower)) return true;
    const seatType = this.getRoleSeatType(actor.teamSlug, actor.roleKey);
    const isRestricted =
      seatType === 'ephemeral' ||
      isGuestRole(actor.roleKey) ||
      ['assistant', 'reviewer'].includes(roleLower);
    if (!isRestricted) return true;
    return actor.roleKey === row.fromRoleKey || actor.roleKey === row.toRoleKey;
  }

  updateHandoff(input: {
    id: string;
    status?: HandoffStatus;
    verdict?: HandoffVerdict;
    resolutionNote?: string;
    appendAssetIds?: string[];
    cascadeChain?: boolean;
    actor?: Actor;
  }): HandoffRecord & { cascadedIds: string[]; skippedIds: string[] } {
    const existing = this.getRawHandoff(input.id);
    if (!existing) {
      throw new HubError(404, 'HANDOFF_NOT_FOUND', `Handoff not found: ${input.id}`);
    }

    // Write boundary: restricted roles can only update handoffs where they are sender or recipient
    if (!this.canActorUpdateHandoffRow(input.actor, existing)) {
      throw new HubError(
        403,
        'ROLE_WRITE_FORBIDDEN',
        `角色 ${input.actor?.roleKey} 不是交接单 ${existing.id} 的参与方，无权修改其状态。`,
      );
    }

    const ts = nowIso();
    const nextStatus = input.status ?? existing.status;
    const cascade = input.cascadeChain !== false;
    const assetIds = Array.from(
      new Set([
        ...existing.assetIds,
        ...(input.appendAssetIds ?? []).map((a) => a.replace(/^hub:\/\/asset\//i, '').toUpperCase()),
      ]),
    );

    const cascadedIds: string[] = [];
    const skippedIds: string[] = [];
    this.withTransaction(() => {
      this.db
        .prepare(
          `UPDATE handoffs
           SET status = ?, verdict = ?, resolution_note = ?, asset_ids_json = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(
          nextStatus,
          input.verdict ?? existing.verdict,
          input.resolutionNote ?? existing.resolutionNote,
          JSON.stringify(assetIds),
          ts,
          existing.id,
        );

      for (const aId of assetIds) {
        this.db
          .prepare('UPDATE assets SET handoff_id = COALESCE(handoff_id, ?) WHERE id = ?')
          .run(existing.id, aId);
      }

      if (cascade && (input.status === 'resolved' || input.status === 'closed')) {
        const chainRows = this.db
          .prepare(
            `SELECT id, parent_id, round, status, from_role_key, to_role_key, resolution_note
             FROM handoffs WHERE chain_id = ?`,
          )
          .all(existing.chainId) as Array<{
          id: string;
          parent_id: string | null;
          round: number;
          status: HandoffStatus;
          from_role_key: string;
          to_role_key: string;
          resolution_note: string;
        }>;

        let candidates: typeof chainRows = [];
        if (input.status === 'resolved') {
          // Only cascade along strict ancestor chain (never same-round sibling branches!)
          const byId = new Map(chainRows.map((r) => [r.id, r]));
          const visited = new Set<string>([existing.id]);
          let cursor: string | null = existing.parentId;
          while (cursor && !visited.has(cursor)) {
            visited.add(cursor);
            const anc = byId.get(cursor);
            if (!anc) break;
            if (anc.status === 'open' || anc.status === 'acked') {
              candidates.push(anc);
            }
            cursor = anc.parent_id;
          }
          // Fallback for legacy imported chains without parent_id links: strictly lower rounds only
          if (!existing.parentId && existing.round > 1) {
            candidates = chainRows.filter(
              (r) =>
                r.id !== existing.id &&
                r.round < existing.round &&
                (r.status === 'open' || r.status === 'acked'),
            );
          }
        } else {
          // status === 'closed': cascade to all other non-closed rows in chain (respecting write boundaries!)
          candidates = chainRows.filter((r) => r.id !== existing.id && r.status !== 'closed');
        }

        const targetStatus = input.status;
        const note = targetStatus === 'closed' ? `随 ${existing.id} 整链结案` : `随 ${existing.id} 自动收口`;
        const stmt = this.db.prepare(
          `UPDATE handoffs SET status = ?, resolution_note = ?, updated_at = ? WHERE id = ?`,
        );
        for (const r of candidates) {
          if (!this.canActorUpdateHandoffRow(input.actor, { fromRoleKey: r.from_role_key, toRoleKey: r.to_role_key })) {
            skippedIds.push(r.id);
            continue;
          }
          stmt.run(targetStatus, appendResolutionNote(r.resolution_note || '', note), ts, r.id);
          cascadedIds.push(r.id);
        }
      }
    });

    return { ...this.getRawHandoff(existing.id)!, cascadedIds, skippedIds };
  }

  cleanupZombieHandoffs(opts: { dryRun?: boolean } = {}): ZombieCleanupReport {
    const dryRun = Boolean(opts.dryRun);
    const rows = this.db
      .prepare(
        `SELECT id, chain_id, parent_id, round, status, resolution_note, created_at
         FROM handoffs
         ORDER BY created_at ASC, round ASC, LENGTH(id) ASC, id ASC`,
      )
      .all() as Array<{
      id: string;
      chain_id: string;
      parent_id: string | null;
      round: number;
      status: HandoffStatus;
      resolution_note: string;
      created_at: string;
    }>;

    const byChain = new Map<string, typeof rows>();
    for (const r of rows) {
      const list = byChain.get(r.chain_id);
      if (list) list.push(r);
      else byChain.set(r.chain_id, [r]);
    }

    const items: ZombieCleanupItem[] = [];
    const updates: Array<{ id: string; toStatus: 'resolved' | 'closed'; nextNote: string }> = [];

    for (const [chainId, chainRows] of byChain.entries()) {
      if (chainRows.length <= 1) continue;
      const head = chainRows[chainRows.length - 1]!;
      const supersededParentIds = new Set<string>();
      for (const r of chainRows) {
        if (r.parent_id) supersededParentIds.add(r.parent_id);
      }
      const hasParentGraph = supersededParentIds.size > 0;
      const targetStatus: 'resolved' | 'closed' = head.status === 'closed' ? 'closed' : 'resolved';

      for (const r of chainRows) {
        if (r.id === head.id) continue;
        if (r.status !== 'open' && r.status !== 'acked') continue;

        // Only treat a row as a zombie if it has actually been superseded by a child round
        // (or, for legacy parentless imported chains, has a strictly lower round than head).
        // Parallel active sibling leaf branches (no child!) are NEVER wrongly closed.
        const isSuperseded = hasParentGraph ? supersededParentIds.has(r.id) : r.round < head.round;
        if (!isSuperseded) continue;

        const reason =
          targetStatus === 'closed'
            ? `历史僵尸链清理（随 ${head.id} 整链结案）`
            : `历史僵尸链清理（已由后续轮次续接）`;

        items.push({
          id: r.id,
          chainId,
          round: r.round,
          fromStatus: r.status,
          toStatus: targetStatus,
          headId: head.id,
          headStatus: head.status,
          reason,
        });
        updates.push({
          id: r.id,
          toStatus: targetStatus,
          nextNote: appendResolutionNote(r.resolution_note || '', reason),
        });
      }
    }

    if (!dryRun && updates.length > 0) {
      const ts = nowIso();
      this.withTransaction(() => {
        const stmt = this.db.prepare(
          'UPDATE handoffs SET status = ?, resolution_note = ?, updated_at = ? WHERE id = ?',
        );
        for (const u of updates) {
          stmt.run(u.toStatus, u.nextNote, ts, u.id);
        }
      });
    }

    return {
      dryRun,
      scannedChains: byChain.size,
      affectedCount: items.length,
      items,
    };
  }

  // ==================== BOARD & FILE CLAIMS ====================

  getBoard(teamSlug: string): { items: BoardItemRecord[]; fileClaims: FileClaimRecord[] } {
    const itemRows = this.db
      .prepare('SELECT * FROM board_items WHERE team_slug = ? ORDER BY updated_at DESC')
      .all(teamSlug) as Array<Record<string, unknown>>;
    const claimRows = this.db
      .prepare('SELECT * FROM file_claims WHERE team_slug = ? ORDER BY claimed_at DESC')
      .all(teamSlug) as Array<Record<string, unknown>>;

    return {
      items: itemRows.map((r) => ({
        id: String(r.id),
        teamSlug: String(r.team_slug),
        title: String(r.title),
        status: r.status as BoardStatus,
        assigneeRole: (r.assignee_role as string | null) ?? null,
        priority: (r.priority as BoardItemRecord['priority']) || 'normal',
        notes: String(r.notes ?? ''),
        relatedHandoffId: (r.related_handoff_id as string | null) ?? null,
        version: Number(r.version),
        createdAt: String(r.created_at),
        updatedAt: String(r.updated_at),
      })),
      fileClaims: claimRows.map((r) => ({
        id: String(r.id),
        teamSlug: String(r.team_slug),
        projectSlug: String(r.project_slug),
        filePath: String(r.file_path),
        ownerRole: String(r.owner_role),
        ownerThreadId: String(r.owner_thread_id ?? ''),
        note: String(r.note ?? ''),
        claimedAt: String(r.claimed_at),
      })),
    };
  }

  upsertBoardItem(input: {
    id?: string;
    teamSlug: string;
    title?: string;
    status?: BoardStatus;
    assigneeRole?: string | null;
    priority?: BoardItemRecord['priority'];
    notes?: string;
    relatedHandoffId?: string | null;
    expectedVersion?: number;
    actor?: Actor;
  }): BoardItemRecord {
    const teamSlug = normalizeSlug(input.teamSlug, true);
    if (!this.getTeam(teamSlug)) {
      throw new HubError(404, 'TEAM_NOT_FOUND', `Team not found: ${teamSlug}`);
    }
    const seatType = this.getRoleSeatType(input.actor?.teamSlug, input.actor?.roleKey);
    assertCanMutateBoardOrGovernance(input.actor, seatType, '修改看板任务');

    const ts = nowIso();
    let itemId = input.id;

    this.withTransaction(() => {
      if (itemId) {
        const cur = this.db
          .prepare('SELECT * FROM board_items WHERE id = ? AND team_slug = ?')
          .get(itemId, teamSlug) as Record<string, unknown> | undefined;
        if (!cur) {
          throw new HubError(404, 'BOARD_ITEM_NOT_FOUND', `Board item not found: ${itemId}`);
        }
        const curVer = Number(cur.version);
        if (input.expectedVersion !== undefined && input.expectedVersion !== curVer) {
          throw new HubError(
            409,
            'VERSION_CONFLICT',
            `Board item ${itemId} version conflict: expected v${input.expectedVersion}, actual v${curVer}.`,
            { currentVersion: curVer },
          );
        }
        this.db
          .prepare(
            `UPDATE board_items
             SET title = ?, status = ?, assignee_role = ?, priority = ?, notes = ?, related_handoff_id = ?,
                 version = version + 1, updated_at = ?
             WHERE id = ?`,
          )
          .run(
            input.title ?? String(cur.title),
            input.status ?? String(cur.status),
            input.assigneeRole === undefined ? (cur.assignee_role as string | null) : input.assigneeRole,
            input.priority ?? String(cur.priority),
            input.notes ?? String(cur.notes ?? ''),
            input.relatedHandoffId === undefined
              ? (cur.related_handoff_id as string | null)
              : input.relatedHandoffId,
            ts,
            itemId,
          );
      } else {
        if (!input.title) {
          throw new HubError(400, 'MISSING_TITLE', 'Board item title is required');
        }
        const seq = nextSequence(this.db, 'board_seq');
        itemId = formatShortId('T', seq);
        this.db
          .prepare(
            `INSERT INTO board_items (
              id, team_slug, title, status, assignee_role, priority, notes, related_handoff_id, version, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
          )
          .run(
            itemId,
            teamSlug,
            input.title,
            input.status || 'todo',
            input.assigneeRole ?? null,
            input.priority || 'normal',
            input.notes || '',
            input.relatedHandoffId ?? null,
            ts,
            ts,
          );
      }
    });

    return this.getBoard(teamSlug).items.find((i) => i.id === itemId)!;
  }

  claimFile(input: {
    teamSlug: string;
    projectSlug: string;
    filePath: string;
    ownerRole: string;
    ownerThreadId?: string;
    note?: string;
    force?: boolean;
    actor?: Actor;
  }): FileClaimRecord {
    const teamSlug = normalizeSlug(input.teamSlug, true);
    const projectSlug = normalizeSlug(input.projectSlug, false);
    const filePath = input.filePath.trim().replace(/\\/g, '/');
    if (!filePath) {
      throw new HubError(400, 'INVALID_FILE_PATH', 'filePath cannot be empty');
    }
    const seatType = this.getRoleSeatType(input.actor?.teamSlug ?? teamSlug, input.actor?.roleKey ?? input.ownerRole);
    assertCanMutateBoardOrGovernance(input.actor ?? { teamSlug, roleKey: input.ownerRole }, seatType, '认领共享文件');

    const ts = nowIso();
    let claimId = '';

    this.withTransaction(() => {
      const existing = this.db
        .prepare('SELECT * FROM file_claims WHERE project_slug = ? AND file_path = ?')
        .get(projectSlug, filePath) as Record<string, unknown> | undefined;

      if (existing) {
        const sameOwner = existing.team_slug === teamSlug && existing.owner_role === input.ownerRole;
        if (!sameOwner && !input.force) {
          throw new HubError(
            409,
            'FILE_ALREADY_CLAIMED',
            `文件 ${projectSlug}/${filePath} 已被 ${existing.team_slug}/${existing.owner_role} 认领（${existing.claimed_at}）。请先协调释放或由经理/主负责传 force=true 接管。`,
            {
              ownerTeamSlug: existing.team_slug,
              ownerRole: existing.owner_role,
              claimedAt: existing.claimed_at,
            },
          );
        }
        claimId = String(existing.id);
        this.db
          .prepare(
            `UPDATE file_claims SET team_slug = ?, owner_role = ?, owner_thread_id = ?, note = ?, claimed_at = ? WHERE id = ?`,
          )
          .run(teamSlug, input.ownerRole, input.ownerThreadId || '', input.note || '', ts, claimId);
      } else {
        const seq = nextSequence(this.db, 'claim_seq');
        claimId = formatShortId('FC', seq);
        this.db
          .prepare(
            `INSERT INTO file_claims (id, team_slug, project_slug, file_path, owner_role, owner_thread_id, note, claimed_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .run(claimId, teamSlug, projectSlug, filePath, input.ownerRole, input.ownerThreadId || '', input.note || '', ts);
      }
    });

    const row = this.db.prepare('SELECT * FROM file_claims WHERE id = ?').get(claimId) as Record<string, unknown>;
    return {
      id: String(row.id),
      teamSlug: String(row.team_slug),
      projectSlug: String(row.project_slug),
      filePath: String(row.file_path),
      ownerRole: String(row.owner_role),
      ownerThreadId: String(row.owner_thread_id ?? ''),
      note: String(row.note ?? ''),
      claimedAt: String(row.claimed_at),
    };
  }

  releaseFile(input: { projectSlug: string; filePath: string; actor?: Actor }): { released: boolean } {
    const projectSlug = normalizeSlug(input.projectSlug, false);
    const filePath = input.filePath.trim().replace(/\\/g, '/');
    const existing = this.db
      .prepare('SELECT * FROM file_claims WHERE project_slug = ? AND file_path = ?')
      .get(projectSlug, filePath) as Record<string, unknown> | undefined;
    if (!existing) {
      return { released: false };
    }
    if (
      input.actor &&
      !input.actor.adminOverride &&
      input.actor.roleKey &&
      input.actor.roleKey !== existing.owner_role &&
      !['lead', 'manager', 'admin', 'system'].includes(input.actor.roleKey.toLowerCase())
    ) {
      throw new HubError(
        403,
        'ROLE_WRITE_FORBIDDEN',
        `只有认领人 (${existing.owner_role}) 或经理/主负责可释放该文件锁。`,
      );
    }
    this.db.prepare('DELETE FROM file_claims WHERE id = ?').run(String(existing.id));
    return { released: true };
  }

  // ==================== BRANCH WRITE LEASES ====================

  getBranchLease(projectSlug: string, branch: string): BranchLeaseRecord | null {
    const row = this.db
      .prepare('SELECT * FROM branch_leases WHERE project_slug = ? AND branch = ?')
      .get(projectSlug, branch) as Record<string, unknown> | undefined;
    return row ? this.mapLease(row) : null;
  }

  listBranchLeases(projectSlug?: string): BranchLeaseRecord[] {
    const rows = projectSlug
      ? (this.db
          .prepare('SELECT * FROM branch_leases WHERE project_slug = ? ORDER BY updated_at DESC')
          .all(projectSlug) as Array<Record<string, unknown>>)
      : (this.db
          .prepare('SELECT * FROM branch_leases ORDER BY updated_at DESC')
          .all() as Array<Record<string, unknown>>);
    return rows.map((r) => this.mapLease(r));
  }

  private mapLease(r: Record<string, unknown>): BranchLeaseRecord {
    return {
      projectSlug: String(r.project_slug),
      branch: String(r.branch),
      teamSlug: String(r.team_slug),
      roleKey: String(r.role_key),
      environmentId: String(r.environment_id ?? ''),
      deviceLabel: String(r.device_label ?? ''),
      workspacePath: String(r.workspace_path ?? ''),
      threadId: String(r.thread_id ?? ''),
      headCommit: String(r.head_commit ?? ''),
      leasedAt: String(r.leased_at),
      updatedAt: String(r.updated_at),
    };
  }

  acquireBranchLease(input: {
    projectSlug: string;
    branch: string;
    teamSlug: string;
    roleKey: string;
    environmentId?: string;
    deviceLabel?: string;
    workspacePath?: string;
    threadId?: string;
    headCommit?: string;
    takeover?: boolean;
    actor?: Actor;
  }): BranchLeaseRecord {
    const seatType = this.getRoleSeatType(input.teamSlug, input.roleKey);
    return this.acquireBranchLeaseInternal({ ...input, seatType });
  }

  private acquireBranchLeaseInternal(input: {
    projectSlug: string;
    branch: string;
    teamSlug: string;
    roleKey: string;
    seatType?: SeatType;
    environmentId?: string;
    deviceLabel?: string;
    workspacePath?: string;
    threadId?: string;
    headCommit?: string;
    takeover?: boolean;
    actor?: Actor;
  }): BranchLeaseRecord {
    const projectSlug = normalizeSlug(input.projectSlug, false);
    const branch = input.branch.trim();
    const teamSlug = normalizeSlug(input.teamSlug, true);
    const roleKey = normalizeSlug(input.roleKey, false);

    assertCanAcquireBranchWriteLease(input.actor ?? { teamSlug, roleKey }, input.seatType);

    const existing = this.getBranchLease(projectSlug, branch);
    const sameHolder =
      existing &&
      existing.teamSlug === teamSlug &&
      existing.roleKey === roleKey &&
      (!input.environmentId || !existing.environmentId || existing.environmentId === input.environmentId);

    if (existing && !sameHolder && !input.takeover) {
      const holderDesc = `${existing.deviceLabel || existing.environmentId || '未知设备'} (${existing.teamSlug}/${existing.roleKey}${existing.workspacePath ? ` @ ${existing.workspacePath}` : ''})`;
      throw new HubError(
        409,
        'BRANCH_LEASE_CONFLICT',
        `分支 ${projectSlug}:${branch} 当前已有活跃写租约，由 ${holderDesc} 持有（最后登记 commit: ${existing.headCommit || '未知'}）。请先确认原设备是否已 git push 并完成交接；确认后传 takeover: true 显式接管写权。`,
        { existingLease: existing },
      );
    }

    const ts = nowIso();
    this.db
      .prepare(
        `INSERT INTO branch_leases (
          project_slug, branch, team_slug, role_key, environment_id, device_label,
          workspace_path, thread_id, head_commit, leased_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(project_slug, branch) DO UPDATE SET
          team_slug = excluded.team_slug,
          role_key = excluded.role_key,
          environment_id = excluded.environment_id,
          device_label = excluded.device_label,
          workspace_path = excluded.workspace_path,
          thread_id = excluded.thread_id,
          head_commit = CASE WHEN excluded.head_commit != '' THEN excluded.head_commit ELSE branch_leases.head_commit END,
          leased_at = CASE WHEN branch_leases.environment_id != excluded.environment_id OR branch_leases.team_slug != excluded.team_slug THEN excluded.leased_at ELSE branch_leases.leased_at END,
          updated_at = excluded.updated_at`,
      )
      .run(
        projectSlug,
        branch,
        teamSlug,
        roleKey,
        input.environmentId || '',
        input.deviceLabel || '',
        input.workspacePath || '',
        input.threadId || '',
        input.headCommit || '',
        ts,
        ts,
      );

    return this.getBranchLease(projectSlug, branch)!;
  }

  releaseBranchLease(projectSlug: string, branch: string): { released: boolean } {
    const res = this.db
      .prepare('DELETE FROM branch_leases WHERE project_slug = ? AND branch = ?')
      .run(normalizeSlug(projectSlug, false), branch.trim());
    return { released: Number(res.changes) > 0 };
  }

  // ==================== ASSETS & SIGNED TRANSFERS ====================

  createAssetFromBuffer(
    buffer: Buffer,
    meta: {
      filename: string;
      mimeType?: string;
      summary?: string;
      projectSlug?: string;
      teamSlug?: string;
      handoffId?: string;
      docId?: string;
      actor?: Actor;
    },
  ): AssetRecord {
    if (buffer.length > this.maxUploadBytes) {
      throw new HubError(413, 'ASSET_TOO_LARGE', `Asset exceeds ${this.maxUploadBytes} bytes`);
    }
    const stored = this.blobs.saveBuffer(buffer);
    return this.insertAssetRecord(stored.sha256, stored.sizeBytes, meta);
  }

  async createAssetFromStream(
    stream: Readable,
    meta: {
      filename: string;
      mimeType?: string;
      summary?: string;
      projectSlug?: string;
      teamSlug?: string;
      handoffId?: string;
      docId?: string;
      actor?: Actor;
    },
  ): Promise<AssetRecord> {
    const stored = await this.blobs.saveStream(stream, this.maxUploadBytes);
    return this.insertAssetRecord(stored.sha256, stored.sizeBytes, meta);
  }

  private insertAssetRecord(
    sha256: string,
    sizeBytes: number,
    meta: {
      filename: string;
      mimeType?: string;
      summary?: string;
      projectSlug?: string;
      teamSlug?: string;
      handoffId?: string;
      docId?: string;
      actor?: Actor;
    },
  ): AssetRecord {
    const ts = nowIso();
    const filename = pathSafeFilename(meta.filename || 'attachment.bin');
    const mimeType = meta.mimeType || inferMimeType(filename);
    const handoffId = meta.handoffId ? meta.handoffId.replace(/^hub:\/\/handoff\//i, '').toUpperCase() : null;

    let assetId = '';
    this.withTransaction(() => {
      const seq = nextSequence(this.db, 'asset_seq');
      assetId = formatShortId('A', seq);
      const uri = buildAssetUri(assetId);
      this.db
        .prepare(
          `INSERT INTO assets (
            id, uri, filename, mime_type, size_bytes, sha256, summary,
            project_slug, team_slug, handoff_id, doc_id, uploaded_by_role, uploaded_by_thread_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          assetId,
          uri,
          filename,
          mimeType,
          sizeBytes,
          sha256,
          meta.summary || '',
          meta.projectSlug || null,
          meta.teamSlug || null,
          handoffId,
          meta.docId || null,
          meta.actor?.roleKey || 'system',
          meta.actor?.threadId || '',
          ts,
        );

      if (handoffId) {
        const h = this.getRawHandoff(handoffId);
        if (h && !h.assetIds.includes(assetId)) {
          const merged = [...h.assetIds, assetId];
          this.db
            .prepare('UPDATE handoffs SET asset_ids_json = ?, updated_at = ? WHERE id = ?')
            .run(JSON.stringify(merged), ts, handoffId);
        }
      }
    });

    return this.getAsset(assetId)!;
  }

  getAsset(idOrUri: string): AssetRecord | null {
    const clean = idOrUri.replace(/^hub:\/\/asset\//i, '').toUpperCase();
    const row = this.db.prepare('SELECT * FROM assets WHERE id = ?').get(clean) as
      | Record<string, unknown>
      | undefined;
    return row ? this.mapAsset(row) : null;
  }

  listAssets(filter: { handoffId?: string; docId?: string; projectSlug?: string; teamSlug?: string; limit?: number } = {}): AssetRecord[] {
    const clauses: string[] = [];
    const args: Array<string | number> = [];
    if (filter.handoffId) {
      clauses.push('handoff_id = ?');
      args.push(filter.handoffId.replace(/^hub:\/\/handoff\//i, '').toUpperCase());
    }
    if (filter.docId) {
      clauses.push('doc_id = ?');
      args.push(filter.docId);
    }
    if (filter.projectSlug) {
      clauses.push('project_slug = ?');
      args.push(filter.projectSlug);
    }
    if (filter.teamSlug) {
      clauses.push('team_slug = ?');
      args.push(filter.teamSlug);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.min(Math.max(filter.limit ?? 50, 1), 200);
    const rows = this.db
      .prepare(`SELECT * FROM assets ${where} ORDER BY created_at DESC LIMIT ?`)
      .all(...args, limit) as Array<Record<string, unknown>>;
    return rows.map((r) => this.mapAsset(r));
  }

  private mapAsset(r: Record<string, unknown>): AssetRecord {
    return {
      id: String(r.id),
      uri: String(r.uri),
      filename: String(r.filename),
      mimeType: String(r.mime_type),
      sizeBytes: Number(r.size_bytes),
      sha256: String(r.sha256),
      summary: String(r.summary ?? ''),
      projectSlug: (r.project_slug as string | null) ?? null,
      teamSlug: (r.team_slug as string | null) ?? null,
      handoffId: (r.handoff_id as string | null) ?? null,
      docId: (r.doc_id as string | null) ?? null,
      uploadedByRole: String(r.uploaded_by_role ?? ''),
      uploadedByThreadId: String(r.uploaded_by_thread_id ?? ''),
      createdAt: String(r.created_at),
    };
  }

  previewAsset(
    idOrUri: string,
    opts: { maxLines?: number; query?: string; maxSampleBytes?: number } = {},
  ): { asset: AssetRecord; preview: AssetPreviewResult } {
    const asset = this.getAsset(idOrUri);
    if (!asset) {
      throw new HubError(404, 'ASSET_NOT_FOUND', `Asset not found: ${idOrUri}`);
    }
    if (!this.blobs.exists(asset.sha256)) {
      throw new HubError(404, 'BLOB_MISSING', `Asset blob missing on disk: ${asset.id}`);
    }
    const maxSampleBytes = Math.min(Math.max(opts.maxSampleBytes ?? 256 * 1024, 4096), 2 * 1024 * 1024);
    const { buffer, totalBytes, truncated } = this.blobs.readPrefix(asset.sha256, maxSampleBytes);
    const preview = previewAssetSample(buffer, totalBytes, truncated, asset.mimeType, asset.filename, opts);
    return { asset, preview };
  }

  createSignedTransferToken(payload: Omit<SignedTransferPayload, 'exp' | 'nonce'>, ttlSeconds = 300): {
    token: string;
    expiresAt: string;
  } {
    const exp = Math.floor(Date.now() / 1000) + Math.min(Math.max(ttlSeconds, 30), 3600);
    const fullPayload: SignedTransferPayload = {
      ...payload,
      exp,
      nonce: crypto.randomBytes(8).toString('hex'),
    };
    const encoded = Buffer.from(JSON.stringify(fullPayload), 'utf8').toString('base64url');
    const sig = crypto.createHmac('sha256', this.signingSecret).update(encoded).digest('base64url');
    return {
      token: `${encoded}.${sig}`,
      expiresAt: new Date(exp * 1000).toISOString(),
    };
  }

  verifySignedTransferToken(token: string): SignedTransferPayload {
    const parts = token.split('.');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      throw new HubError(401, 'INVALID_SIGNATURE', 'Invalid transfer token format');
    }
    const [encoded, sig] = parts;
    const expected = crypto.createHmac('sha256', this.signingSecret).update(encoded).digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      throw new HubError(401, 'INVALID_SIGNATURE', 'Invalid transfer token signature');
    }
    const parsed = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as SignedTransferPayload;
    if (parsed.exp < Math.floor(Date.now() / 1000)) {
      throw new HubError(401, 'TOKEN_EXPIRED', 'Transfer token has expired');
    }
    return parsed;
  }

  // ==================== SEARCH & TIMELINE ====================

  private syncFts(
    entityType: 'doc' | 'handoff',
    entityId: string,
    uri: string,
    projectSlugsJson: string,
    teamSlug: string,
    title: string,
    summary: string,
    body: string,
  ): void {
    this.db.prepare('DELETE FROM search_fts WHERE entity_type = ? AND entity_id = ?').run(entityType, entityId);
    this.db
      .prepare(
        `INSERT INTO search_fts (entity_type, entity_id, uri, project_slugs, team_slug, title, summary, body)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(entityType, entityId, uri, projectSlugsJson, teamSlug, title, summary, body);
  }

  search(input: {
    query: string;
    projectSlug?: string;
    teamSlug?: string;
    entityType?: 'doc' | 'handoff' | 'all';
    limit?: number;
  }) {
    const q = input.query.trim();
    if (!q) {
      return [];
    }
    const limit = Math.min(Math.max(input.limit ?? 20, 1), 100);
    const results = new Map<
      string,
      {
        entityType: 'doc' | 'handoff';
        entityId: string;
        uri: string;
        teamSlug: string;
        projectSlugs: string[];
        title: string;
        summary: string;
        snippet: string;
      }
    >();

    // 1. Try FTS5 query first
    try {
      const ftsQuery = q
        .split(/\s+/)
        .filter(Boolean)
        .map((w) => `"${w.replace(/"/g, '""')}"`)
        .join(' AND ');
      const ftsRows = this.db
        .prepare(
          `SELECT entity_type, entity_id, uri, project_slugs, team_slug, title, summary,
                  snippet(search_fts, 7, '[', ']', '...', 18) AS snippet
           FROM search_fts WHERE search_fts MATCH ? LIMIT ?`,
        )
        .all(ftsQuery, limit * 2) as Array<Record<string, unknown>>;

      for (const r of ftsRows) {
        const key = `${r.entity_type}:${r.entity_id}`;
        results.set(key, {
          entityType: r.entity_type as 'doc' | 'handoff',
          entityId: String(r.entity_id),
          uri: String(r.uri),
          teamSlug: String(r.team_slug ?? ''),
          projectSlugs: JSON.parse(String(r.project_slugs || '[]')) as string[],
          title: String(r.title ?? ''),
          summary: String(r.summary ?? ''),
          snippet: String(r.snippet ?? ''),
        });
      }
    } catch {
      // Fall back cleanly to LIKE search
    }

    // 2. Augment with LIKE substring search for CJK / short tokens
    const likePattern = `%${q}%`;
    if (!input.entityType || input.entityType === 'all' || input.entityType === 'doc') {
      const docRows = this.db
        .prepare(
          `SELECT id, uri, scope, scope_key, title, summary, content FROM docs
           WHERE title LIKE ? OR summary LIKE ? OR content LIKE ? ORDER BY updated_at DESC LIMIT ?`,
        )
        .all(likePattern, likePattern, likePattern, limit) as Array<Record<string, unknown>>;
      for (const r of docRows) {
        const key = `doc:${r.id}`;
        if (results.has(key)) continue;
        const scope = String(r.scope);
        const scopeKey = String(r.scope_key);
        const pSlugs =
          scope === 'project'
            ? [scopeKey]
            : scope === 'team'
              ? (this.getTeam(scopeKey)?.projectSlugs ?? [])
              : [];
        results.set(key, {
          entityType: 'doc',
          entityId: String(r.id),
          uri: String(r.uri),
          teamSlug: scope === 'team' ? scopeKey : scope,
          projectSlugs: pSlugs,
          title: String(r.title),
          summary: String(r.summary ?? ''),
          snippet: extractSnippet(String(r.content ?? ''), q),
        });
      }
    }

    if (!input.entityType || input.entityType === 'all' || input.entityType === 'handoff') {
      const hRows = this.db
        .prepare(
          `SELECT id, uri, to_team_slug, project_slugs_json, title, summary, body FROM handoffs
           WHERE title LIKE ? OR summary LIKE ? OR body LIKE ? ORDER BY created_at DESC LIMIT ?`,
        )
        .all(likePattern, likePattern, likePattern, limit) as Array<Record<string, unknown>>;
      for (const r of hRows) {
        const key = `handoff:${r.id}`;
        if (results.has(key)) continue;
        results.set(key, {
          entityType: 'handoff',
          entityId: String(r.id),
          uri: String(r.uri),
          teamSlug: String(r.to_team_slug),
          projectSlugs: JSON.parse(String(r.project_slugs_json || '[]')) as string[],
          title: String(r.title),
          summary: String(r.summary ?? ''),
          snippet: extractSnippet(String(r.body ?? ''), q),
        });
      }
    }

    return Array.from(results.values())
      .filter((item) => {
        if (input.entityType && input.entityType !== 'all' && item.entityType !== input.entityType) {
          return false;
        }
        if (input.teamSlug && item.teamSlug !== input.teamSlug) return false;
        if (input.projectSlug && !item.projectSlugs.includes(input.projectSlug)) return false;
        return true;
      })
      .slice(0, limit);
  }

  queryTimeline(input: {
    from?: string;
    until?: string;
    projectSlugs?: string[];
    teamSlug?: string;
    includeOpen?: boolean;
  } = {}) {
    const fromIso = normalizeDateBound(input.from, 'start');
    const untilIso = normalizeDateBound(input.until, 'end');
    const includeOpen = input.includeOpen ?? true;

    const handoffs = this.listHandoffs({
      teamSlug: input.teamSlug,
      since: fromIso,
      until: untilIso,
      limit: 200,
    }).filter((h) => {
      if (!includeOpen && (h.status === 'open' || h.status === 'acked')) return false;
      if (input.projectSlugs && input.projectSlugs.length > 0) {
        return h.projectSlugs.some((p) => input.projectSlugs!.includes(p));
      }
      return true;
    });

    const docClauses: string[] = [];
    const docArgs: string[] = [];
    if (fromIso) {
      docClauses.push('updated_at >= ?');
      docArgs.push(fromIso);
    }
    if (untilIso) {
      docClauses.push('updated_at <= ?');
      docArgs.push(untilIso);
    }
    docClauses.push("kind IN ('decision', 'knowledge')");
    const docRows = this.db
      .prepare(
        `SELECT id, uri, scope, scope_key, kind, doc_key, title, summary, version, updated_by_role, updated_at
         FROM docs WHERE ${docClauses.join(' AND ')} ORDER BY updated_at DESC LIMIT 100`,
      )
      .all(...docArgs) as Array<Record<string, unknown>>;

    const docUpdates = docRows
      .map((r) => {
        const scope = String(r.scope);
        const scopeKey = String(r.scope_key);
        const pSlugs =
          scope === 'project'
            ? [scopeKey]
            : scope === 'team'
              ? (this.getTeam(scopeKey)?.projectSlugs ?? [])
              : [];
        return {
          id: String(r.id),
          uri: String(r.uri),
          scope,
          scopeKey,
          kind: String(r.kind),
          docKey: String(r.doc_key),
          title: String(r.title),
          summary: String(r.summary ?? ''),
          version: Number(r.version),
          projectSlugs: pSlugs,
          updatedByRole: String(r.updated_by_role ?? ''),
          updatedAt: String(r.updated_at),
        };
      })
      .filter((d) => {
        if (input.teamSlug && d.scope === 'team' && d.scopeKey !== input.teamSlug) return false;
        if (input.projectSlugs && input.projectSlugs.length > 0) {
          return d.projectSlugs.some((p) => input.projectSlugs!.includes(p));
        }
        return true;
      });

    // Group by project for weekly summary ergonomics
    const byProject: Record<
      string,
      {
        projectSlug: string;
        handoffs: typeof handoffs;
        docUpdates: typeof docUpdates;
      }
    > = {};

    const ensureBucket = (p: string) => {
      if (!byProject[p]) {
        byProject[p] = { projectSlug: p, handoffs: [], docUpdates: [] };
      }
      return byProject[p]!;
    };

    for (const h of handoffs) {
      const targets = h.projectSlugs.length > 0 ? h.projectSlugs : ['unassigned'];
      for (const p of targets) ensureBucket(p).handoffs.push(h);
    }
    for (const d of docUpdates) {
      const targets = d.projectSlugs.length > 0 ? d.projectSlugs : ['global'];
      for (const p of targets) ensureBucket(p).docUpdates.push(d);
    }

    return {
      range: { from: fromIso ?? null, until: untilIso ?? null },
      totals: {
        handoffs: handoffs.length,
        closedOrResolved: handoffs.filter((h) => h.status === 'closed' || h.status === 'resolved').length,
        openOrAcked: handoffs.filter((h) => h.status === 'open' || h.status === 'acked').length,
        docUpdates: docUpdates.length,
      },
      byProject: Object.values(byProject),
    };
  }
}

function appendResolutionNote(existing: string, addition: string): string {
  const trimmed = existing.trim();
  if (!trimmed) return addition;
  if (trimmed.includes(addition)) return trimmed;
  return `${trimmed}\n${addition}`;
}

function compareHandoffProgress(
  a: { createdAt: string; round: number; id: string },
  b: { createdAt: string; round: number; id: string },
): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  if (a.round !== b.round) return a.round - b.round;
  if (a.id.length !== b.id.length) return a.id.length - b.id.length;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function extractSnippet(text: string, query: string): string {
  const idx = text.toLowerCase().indexOf(query.toLowerCase());
  if (idx < 0) return text.slice(0, 140).replace(/\r?\n/g, ' ');
  const start = Math.max(0, idx - 50);
  const end = Math.min(text.length, idx + query.length + 90);
  return `${start > 0 ? '...' : ''}${text.slice(start, end).replace(/\r?\n/g, ' ')}${end < text.length ? '...' : ''}`;
}

function normalizeDateBound(raw: string | undefined, edge: 'start' | 'end'): string | undefined {
  if (!raw || !raw.trim()) return undefined;
  const t = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(t)) {
    return edge === 'start' ? `${t}T00:00:00.000Z` : `${t}T23:59:59.999Z`;
  }
  return t;
}

function pathSafeFilename(name: string): string {
  const base = name.replace(/\\/g, '/').split('/').pop() || 'attachment.bin';
  return base.replace(/[^\w.\-()\u4e00-\u9fa5 ]+/g, '_').slice(0, 160) || 'attachment.bin';
}

export function inferMimeType(filename: string): string {
  const ext = filename.toLowerCase().split('.').pop() || '';
  const map: Record<string, string> = {
    md: 'text/markdown; charset=utf-8',
    txt: 'text/plain; charset=utf-8',
    log: 'text/plain; charset=utf-8',
    csv: 'text/csv; charset=utf-8',
    tsv: 'text/tab-separated-values; charset=utf-8',
    json: 'application/json; charset=utf-8',
    jsonl: 'application/x-ndjson; charset=utf-8',
    yaml: 'text/yaml; charset=utf-8',
    yml: 'text/yaml; charset=utf-8',
    xml: 'application/xml; charset=utf-8',
    html: 'text/html; charset=utf-8',
    css: 'text/css; charset=utf-8',
    js: 'text/javascript; charset=utf-8',
    ts: 'text/typescript; charset=utf-8',
    py: 'text/x-python; charset=utf-8',
    sql: 'text/x-sql; charset=utf-8',
    png: 'image/png',
    jpg: 'image/jpeg',
    jpeg: 'image/jpeg',
    webp: 'image/webp',
    gif: 'image/gif',
    svg: 'image/svg+xml',
    pdf: 'application/pdf',
    zip: 'application/zip',
    gz: 'application/gzip',
  };
  return map[ext] || 'application/octet-stream';
}
