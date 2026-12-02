import { TEAMS, isTeam, type Team } from '../../shared/contracts.js';

export const WORKSHOP_TRANSITION_PRESENCE_WINDOW_MS = 60_000;
export const UNASSIGNED_SLOT_STALE_MS = 60_000;
export const TRANSITION_STALE_DROP_GRACE_MS = 15_000;

export interface TransitionParticipantSession {
  id: string;
  status: unknown;
  team: unknown;
  expiresAtMs: number | null;
  lastSeenAtMs: number | null;
}

export interface TransitionTeamLease {
  team: Team;
  exists: boolean;
  activeParticipantId: string | null;
  activeDeviceExpiresAtMs: number | null;
}

interface SelectRequiredTransitionTeamsInput {
  sessions: readonly TransitionParticipantSession[];
  teamLeases: readonly TransitionTeamLease[];
  nowMs: number;
  limit: number;
}

export const selectRequiredTransitionTeams = ({
  sessions,
  teamLeases,
  nowMs,
  limit,
}: SelectRequiredTransitionTeamsInput): Team[] => {
  const presenceCutoffMs = nowMs - WORKSHOP_TRANSITION_PRESENCE_WINDOW_MS;
  const recentlyPresentSessions = sessions.filter((session) => (
    session.status === 'active'
    && isTeam(session.team)
    && typeof session.expiresAtMs === 'number'
    && session.expiresAtMs > nowMs
    && typeof session.lastSeenAtMs === 'number'
    && session.lastSeenAtMs >= presenceCutoffMs
  ));

  return TEAMS.filter((team) => {
    const lease = teamLeases.find((candidate) => candidate.team === team);
    if (!lease?.exists
      || typeof lease.activeParticipantId !== 'string'
      || typeof lease.activeDeviceExpiresAtMs !== 'number'
      || lease.activeDeviceExpiresAtMs <= nowMs) {
      return false;
    }
    return recentlyPresentSessions.some((session) => (
      session.id === lease.activeParticipantId && session.team === team
    ));
  }).slice(0, Math.max(0, limit));
};

export type StaleRequestedTransitionReason = 'deadlineExpired' | 'invalidDeadline';

export type RequestedTransitionClassification =
  | { state: 'none' }
  | { state: 'active' }
  | {
    state: 'stale';
    transitionId: string | null;
    reason: StaleRequestedTransitionReason;
  };

interface ClassifyRequestedTransitionInput {
  state: unknown;
  transitionId: unknown;
  deadlineMs: number | null;
  nowMs: number;
}

export const classifyRequestedTransition = ({
  state,
  transitionId,
  deadlineMs,
  nowMs,
}: ClassifyRequestedTransitionInput): RequestedTransitionClassification => {
  if (state !== 'requested') return { state: 'none' };
  if (typeof deadlineMs !== 'number' || !Number.isFinite(deadlineMs)) {
    return {
      state: 'stale',
      transitionId: typeof transitionId === 'string' ? transitionId : null,
      reason: 'invalidDeadline',
    };
  }
  if (deadlineMs > nowMs) return { state: 'active' };
  return {
    state: 'stale',
    transitionId: typeof transitionId === 'string' ? transitionId : null,
    reason: 'deadlineExpired',
  };
};

export interface DeviceSlotRecord {
  exists: boolean;
  participantId: string | null;
  expiresAtMs: number | null;
}

export interface DeviceSlotSessionRecord {
  id: string;
  team: unknown;
  lastSeenAtMs: number | null;
}

export interface FindReusableDeviceSlotInput {
  uid: string;
  existingSlotIndex: unknown;
  slots: readonly DeviceSlotRecord[];
  sessions?: readonly DeviceSlotSessionRecord[];
  nowMs: number;
}

export const findReusableDeviceSlotIndex = ({
  uid,
  existingSlotIndex,
  slots,
  sessions = [],
  nowMs,
}: FindReusableDeviceSlotInput): number => {
  if (typeof existingSlotIndex === 'number'
    && Number.isInteger(existingSlotIndex)
    && existingSlotIndex >= 0
    && existingSlotIndex < slots.length
    && slots[existingSlotIndex]?.participantId === uid) {
    return existingSlotIndex;
  }

  const primaryIndex = slots.findIndex((slot) => (
    !slot.exists
    || slot.participantId === uid
    || typeof slot.expiresAtMs !== 'number'
    || !Number.isFinite(slot.expiresAtMs)
    || slot.expiresAtMs <= nowMs
  ));
  if (primaryIndex >= 0) return primaryIndex;

  const staleCutoffMs = nowMs - UNASSIGNED_SLOT_STALE_MS;
  const sessionById = new Map(sessions.map((session) => [session.id, session]));
  let bestIndex = -1;
  let bestLastSeenMs = Number.POSITIVE_INFINITY;

  for (let index = 0; index < slots.length; index += 1) {
    const slot = slots[index];
    if (!slot.participantId) continue;
    const session = sessionById.get(slot.participantId);
    if (!session || session.team !== null) continue;
    const hasFiniteLastSeen = typeof session.lastSeenAtMs === 'number'
      && Number.isFinite(session.lastSeenAtMs);
    if (hasFiniteLastSeen && (session.lastSeenAtMs as number) >= staleCutoffMs) continue;
    const rank = hasFiniteLastSeen ? (session.lastSeenAtMs as number) : Number.NEGATIVE_INFINITY;
    if (bestIndex < 0 || rank < bestLastSeenMs) {
      bestIndex = index;
      bestLastSeenMs = rank;
    }
  }

  return bestIndex;
};

export interface FilterStillPresentPendingTeamsInput {
  requiredTeams: readonly Team[];
  acknowledgedTeams: readonly Team[];
  sessions: readonly TransitionParticipantSession[];
  teamLeases: readonly TransitionTeamLease[];
  transitionRequestedAtMs: number | null;
  deadlineMs: number | null;
  nowMs: number;
}

export interface FilterStillPresentPendingTeamsResult {
  missingTeams: Team[];
  canDropOfflineTeams: boolean;
  stillPresentMissingTeams: Team[];
  staleDroppedTeams: Team[];
}

export const filterStillPresentPendingTeams = ({
  requiredTeams,
  acknowledgedTeams,
  sessions,
  teamLeases,
  transitionRequestedAtMs,
  deadlineMs,
  nowMs,
}: FilterStillPresentPendingTeamsInput): FilterStillPresentPendingTeamsResult => {
  const missingTeams = requiredTeams.filter((team) => !acknowledgedTeams.includes(team));
  const deadlineReached = typeof deadlineMs === 'number'
    && Number.isFinite(deadlineMs)
    && nowMs >= deadlineMs;
  const graceElapsed = typeof transitionRequestedAtMs === 'number'
    && Number.isFinite(transitionRequestedAtMs)
    && nowMs - transitionRequestedAtMs >= TRANSITION_STALE_DROP_GRACE_MS;
  const canDropOfflineTeams = deadlineReached || graceElapsed;

  if (missingTeams.length === 0 || !canDropOfflineTeams) {
    return {
      missingTeams,
      canDropOfflineTeams,
      stillPresentMissingTeams: missingTeams,
      staleDroppedTeams: [],
    };
  }

  const stillPresentSet = new Set(selectRequiredTransitionTeams({
    sessions,
    teamLeases,
    nowMs,
    limit: TEAMS.length,
  }));
  const stillPresentMissingTeams = missingTeams.filter((team) => stillPresentSet.has(team));
  const staleDroppedTeams = missingTeams.filter((team) => !stillPresentSet.has(team));

  return {
    missingTeams,
    canDropOfflineTeams,
    stillPresentMissingTeams,
    staleDroppedTeams,
  };
};
