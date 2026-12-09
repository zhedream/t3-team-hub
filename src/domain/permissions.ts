import { HubError, type Actor, type DocKind, type DocScope, type SeatType } from '../types.js';

const READONLY_CODE_ROLES = new Set(['assistant', 'reviewer', 'observer']);

export function isGuestRole(roleKey?: string): boolean {
  if (!roleKey) return false;
  return roleKey.startsWith('guest:') || roleKey === 'guest';
}

export function isRestrictedRole(roleKey?: string, seatType?: SeatType): boolean {
  if (seatType === 'ephemeral') return true;
  if (!roleKey) return false;
  if (isGuestRole(roleKey)) return true;
  return READONLY_CODE_ROLES.has(roleKey.toLowerCase());
}

export function assertCanWriteDoc(params: {
  actor?: Actor;
  seatType?: SeatType;
  scope: DocScope;
  kind: DocKind;
  docKey: string;
}): void {
  const { actor, seatType, scope, kind, docKey } = params;
  if (!actor || actor.adminOverride || !actor.roleKey || actor.roleKey === 'system' || actor.roleKey === 'admin') {
    return;
  }

  const role = actor.roleKey.toLowerCase();

  if (seatType === 'ephemeral' || isGuestRole(role)) {
    throw new HubError(
      403,
      'ROLE_WRITE_FORBIDDEN',
      `临时协作者 (${actor.roleKey}) 无权修改正式文档 (${scope}/${docKey})，请通过 handoff_create 投递交接单给正式岗位。`,
      { roleKey: actor.roleKey, scope, docKey },
    );
  }

  if (role === 'assistant' || role === 'observer') {
    throw new HubError(
      403,
      'ROLE_WRITE_FORBIDDEN',
      `角色 ${actor.roleKey} 仅允许写入自己署名的 handoff 与 rule_ack，无权直接修改 ${scope}/${docKey}（如需管理员豁免可显式传 adminOverride: true）。`,
      { roleKey: actor.roleKey, scope, docKey },
    );
  }

  if (role === 'reviewer') {
    const allowedReviewerDoc = kind === 'knowledge' && docKey.endsWith('conventions');
    if (!allowedReviewerDoc) {
      throw new HubError(
        403,
        'ROLE_WRITE_FORBIDDEN',
        `代码审查员 (reviewer) 仅允许写 handoff、rule_ack 及 knowledge/conventions，无权修改 ${scope}/${docKey}。`,
        { roleKey: actor.roleKey, scope, docKey },
      );
    }
  }

  if ((scope === 'global' || kind === 'rules' || kind === 'role') && !['lead', 'manager', 'boot'].includes(role)) {
    throw new HubError(
      403,
      'ROLE_WRITE_FORBIDDEN',
      `仅主负责 (lead)、经理 (manager) 或管理员可修改全局/规则/角色文档 (${scope}/${docKey})，当前角色：${actor.roleKey}。`,
      { roleKey: actor.roleKey, scope, docKey },
    );
  }
}

export function assertCanMutateBoardOrGovernance(actor?: Actor, seatType?: SeatType, action = '此操作'): void {
  if (!actor || actor.adminOverride || !actor.roleKey || actor.roleKey === 'system' || actor.roleKey === 'admin') {
    return;
  }
  const role = actor.roleKey.toLowerCase();
  if (isRestrictedRole(role, seatType)) {
    throw new HubError(
      403,
      'ROLE_WRITE_FORBIDDEN',
      `角色 ${actor.roleKey}${seatType === 'ephemeral' ? ' (ephemeral)' : ''} 无权执行${action}。`,
      { roleKey: actor.roleKey, seatType },
    );
  }
}

export function assertCanAcquireBranchWriteLease(actor?: Actor, seatType?: SeatType): void {
  if (!actor || actor.adminOverride || !actor.roleKey || actor.roleKey === 'system' || actor.roleKey === 'admin') {
    return;
  }
  const role = actor.roleKey.toLowerCase();
  if (isRestrictedRole(role, seatType)) {
    throw new HubError(
      403,
      'LEASE_ROLE_FORBIDDEN',
      `只读/临时角色 (${actor.roleKey}) 无需也不能抢占分支活跃写租约，请直接以只读方式核对 commit SHA。`,
      { roleKey: actor.roleKey, seatType },
    );
  }
}
