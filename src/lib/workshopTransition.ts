import type {
  CancelWorkshopTransitionInput,
  CancelWorkshopTransitionOutput,
  RequestWorkshopTransitionInput,
  RequestWorkshopTransitionOutput,
} from '../../shared/contracts';
import type { ParticipantSession, WorkshopTransition } from '../hooks/useRealtime';

export const WORKSHOP_TRANSITION_OFFLINE_WINDOW_MS = 60_000;
export const WORKSHOP_TRANSITION_AUTO_COMMIT_MIN_ELAPSED_MS = 15_000;

export type WorkshopTransitionWithTeams = WorkshopTransition & {
  requiredTeams?: readonly string[];
  acknowledgedTeams?: readonly string[];
};

type TransitionCommandClient = {
  cancelWorkshopTransition: (
    input: CancelWorkshopTransitionInput,
  ) => Promise<CancelWorkshopTransitionOutput>;
  requestWorkshopTransition: (
    input: RequestWorkshopTransitionInput,
  ) => Promise<RequestWorkshopTransitionOutput>;
};

type IdempotencyKeyFactory = (operation: string) => string;

const acknowledgementCount = (value: string[] | number) => (
  typeof value === 'number' && Number.isFinite(value)
    ? Math.max(0, Math.floor(value))
    : Array.isArray(value)
      ? value.length
      : 0
);

const extractTeamList = (value: unknown): string[] => (
  Array.isArray(value)
    ? Array.from(new Set(value.filter((entry): entry is string => typeof entry === 'string' && entry.length > 0)))
    : []
);

export const getPendingTransitionTeams = (
  transition: WorkshopTransitionWithTeams | null | undefined,
): string[] => {
  if (!transition || transition.state !== 'requested') return [];

  const requiredTeams = Array.isArray(transition.requiredTeams)
    ? extractTeamList(transition.requiredTeams)
    : extractTeamList(transition.requiredAcks);
  if (requiredTeams.length === 0) return [];

  const acknowledgedTeams = new Set(
    Array.isArray(transition.acknowledgedTeams)
      ? extractTeamList(transition.acknowledgedTeams)
      : extractTeamList(transition.receivedAcks),
  );

  return requiredTeams.filter((team) => !acknowledgedTeams.has(team));
};

export const formatRemainingSeconds = (deadlineMs: number, nowMs: number): string => {
  if (!Number.isFinite(deadlineMs) || !Number.isFinite(nowMs)) return '00:00';
  const remainingMs = Math.max(0, deadlineMs - nowMs);
  const totalSeconds = Math.ceil(remainingMs / 1000);
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${String(minutes).padStart(2, '0')}:${String(seconds).padStart(2, '0')}`;
};

export const isTransitionTeamOffline = (
  team: string,
  participantSessions: readonly ParticipantSession[],
  nowMs: number,
): boolean => !participantSessions.some((session) => (
  session.team === team
  && session.status === 'active'
  && Number.isFinite(session.expiresAt)
  && session.expiresAt > nowMs
  && Number.isFinite(session.lastSeenAt)
  && session.lastSeenAt > 0
  && (nowMs - session.lastSeenAt) <= WORKSHOP_TRANSITION_OFFLINE_WINDOW_MS
));

export const shouldAutoCommitAfterOfflineDrop = (
  transition: WorkshopTransitionWithTeams | null | undefined,
  participantSessions: readonly ParticipantSession[],
  nowMs: number,
): boolean => {
  if (!transition || transition.state !== 'requested') return false;

  const pendingTeams = getPendingTransitionTeams(transition);
  if (pendingTeams.length === 0) return false;

  const progress = getWorkshopTransitionProgress(transition, nowMs);
  const hasValidRequestedAt = Number.isFinite(transition.requestedAt) && transition.requestedAt > 0;
  const minElapsedReached = hasValidRequestedAt
    && (nowMs - transition.requestedAt) >= WORKSHOP_TRANSITION_AUTO_COMMIT_MIN_ELAPSED_MS;

  if (!progress.expired && !minElapsedReached) return false;

  return pendingTeams.every((team) => isTransitionTeamOffline(team, participantSessions, nowMs));
};

export const getWorkshopTransitionProgress = (
  transition: WorkshopTransition | null,
  now: number,
) => {
  if (!transition || transition.state !== 'requested') {
    return {
      required: 0,
      received: 0,
      pending: 0,
      expired: false,
    };
  }

  const required = acknowledgementCount(transition.requiredAcks);
  const received = acknowledgementCount(transition.receivedAcks);

  return {
    required,
    received,
    pending: Math.max(0, required - received),
    expired: !Number.isFinite(transition.expiresAt)
      || transition.expiresAt <= 0
      || transition.expiresAt <= now,
  };
};

const isSettledTransitionError = (error: unknown) => {
  if (!error || typeof error !== 'object' || !('code' in error)) return false;
  const code = String(error.code);
  return code === 'failed-precondition' || code === 'functions/failed-precondition';
};

export const requestWorkshopFinalization = async (
  workshopId: string,
  activeTransition: WorkshopTransition | null,
  commands: TransitionCommandClient,
  createKey: IdempotencyKeyFactory,
  now = Date.now(),
) => {
  const activeTransitionExpired = getWorkshopTransitionProgress(activeTransition, now).expired;

  if (
    activeTransition?.state === 'requested'
    && activeTransition.complete
    && !activeTransitionExpired
  ) {
    return { state: 'already-requested' as const };
  }

  if (activeTransition?.state === 'requested') {
    try {
      await commands.cancelWorkshopTransition({
        workshopId,
        transitionId: activeTransition.id,
        reason: 'Cambio de fase cancelado para finalizar el workshop',
        idempotencyKey: createKey('cancelWorkshopTransition'),
      });
    } catch (error: unknown) {
      // The transition may have committed between the realtime snapshot and
      // this command. Requesting completion from the new canonical state is safe.
      if (!isSettledTransitionError(error)) throw error;
    }
  }

  const result = await commands.requestWorkshopTransition({
    workshopId,
    complete: true,
    idempotencyKey: createKey('requestWorkshopTransition'),
  });

  return { state: 'requested' as const, result };
};
