import assert from 'node:assert/strict';
import test from 'node:test';
import type {
  CancelWorkshopTransitionInput,
  RequestWorkshopTransitionInput,
} from '../../shared/contracts';
import type { ParticipantSession } from '../hooks/useRealtime';
import {
  formatRemainingSeconds,
  getPendingTransitionTeams,
  getWorkshopTransitionProgress,
  isTransitionTeamOffline,
  requestWorkshopFinalization,
  shouldAutoCommitAfterOfflineDrop,
  type WorkshopTransitionWithTeams,
} from './workshopTransition';

const transition = (
  overrides: Partial<WorkshopTransitionWithTeams> = {},
): WorkshopTransitionWithTeams => ({
  id: 'transition-1',
  state: 'requested',
  targetPhase: 'Proyectar',
  complete: false,
  requiredAcks: 2,
  receivedAcks: 0,
  requestedAt: 1_000,
  expiresAt: 121_000,
  ...overrides,
});

const participantSession = (
  overrides: Partial<ParticipantSession> = {},
): ParticipantSession => ({
  id: 'participant-1',
  team: 'Aire',
  status: 'active',
  joinedAt: 1_000,
  lastSeenAt: 50_000,
  expiresAt: 300_000,
  lastSavedAt: 50_000,
  persistedRevision: 1,
  transitionAckId: null,
  ...overrides,
});

const commandHarness = () => {
  const calls: string[] = [];
  const cancelled: CancelWorkshopTransitionInput[] = [];
  const requested: RequestWorkshopTransitionInput[] = [];
  return {
    calls,
    cancelled,
    requested,
    commands: {
      cancelWorkshopTransition: async (input: CancelWorkshopTransitionInput) => {
        calls.push('cancel');
        cancelled.push(input);
        return {
          workshopId: input.workshopId,
          transitionId: input.transitionId,
          state: 'cancelled' as const,
          updatedAt: 1,
        };
      },
      requestWorkshopTransition: async (input: RequestWorkshopTransitionInput) => {
        calls.push('request');
        requested.push(input);
        return {
          workshopId: input.workshopId,
          transitionId: 'transition-finalize',
          kind: 'complete' as const,
          targetPhase: null,
          state: 'requested' as const,
          requiredAcks: 2,
          receivedAcks: 0,
          expiresAt: 300_000,
        };
      },
    },
  };
};

const keyFactory = (operation: string) => operation + ':test-key';

test('marks a transition as expired without losing its pending acknowledgement count', () => {
  assert.deepEqual(getWorkshopTransitionProgress(transition(), 121_001), {
    required: 2,
    received: 0,
    pending: 2,
    expired: true,
  });
});

test('treats missing legacy deadlines as expired instead of locking the interface forever', () => {
  for (const expiresAt of [0, Number.NaN]) {
    assert.equal(getWorkshopTransitionProgress(transition({ expiresAt }), 120_000).expired, true);
  }
});

test('normalizes legacy acknowledgement arrays and clamps pending teams', () => {
  assert.deepEqual(getWorkshopTransitionProgress(transition({
    requiredAcks: ['Agua', 'Aire'],
    receivedAcks: ['Agua', 'Aire', 'Fuego'],
  }), 120_000), {
    required: 2,
    received: 3,
    pending: 0,
    expired: false,
  });
});

test('starts a secure finalization directly when there is no pending transition', async () => {
  const harness = commandHarness();
  const result = await requestWorkshopFinalization(
    'workshop-1',
    null,
    harness.commands,
    keyFactory,
  );

  assert.equal(result.state, 'requested');
  assert.deepEqual(harness.calls, ['request']);
  assert.equal(harness.requested[0]?.complete, true);
});

test('an owner can cancel a stuck phase transition before requesting finalization', async () => {
  const harness = commandHarness();
  await requestWorkshopFinalization(
    'workshop-1',
    transition({ expiresAt: 2_000 }),
    harness.commands,
    keyFactory,
  );

  assert.deepEqual(harness.calls, ['cancel', 'request']);
  assert.equal(harness.cancelled[0]?.transitionId, 'transition-1');
  assert.match(harness.cancelled[0]?.reason || '', /finalizar el workshop/);
  assert.equal(harness.requested[0]?.complete, true);
});

test('continues after the previous transition settles during the cancellation race', async () => {
  const harness = commandHarness();
  harness.commands.cancelWorkshopTransition = async () => {
    harness.calls.push('cancel');
    throw Object.assign(new Error('already committed'), {
      code: 'functions/failed-precondition',
    });
  };

  await requestWorkshopFinalization(
    'workshop-1',
    transition(),
    harness.commands,
    keyFactory,
  );

  assert.deepEqual(harness.calls, ['cancel', 'request']);
});

test('does not request finalization when cancellation fails for authorization or connectivity', async () => {
  const harness = commandHarness();
  harness.commands.cancelWorkshopTransition = async () => {
    harness.calls.push('cancel');
    throw Object.assign(new Error('permission denied'), {
      code: 'functions/permission-denied',
    });
  };

  await assert.rejects(() => requestWorkshopFinalization(
    'workshop-1',
    transition(),
    harness.commands,
    keyFactory,
  ));
  assert.deepEqual(harness.calls, ['cancel']);
});

test('does not duplicate an existing completion transition', async () => {
  const harness = commandHarness();
  const result = await requestWorkshopFinalization(
    'workshop-1',
    transition({ complete: true }),
    harness.commands,
    keyFactory,
    120_000,
  );

  assert.equal(result.state, 'already-requested');
  assert.deepEqual(harness.calls, []);
});

test('replaces an expired completion request instead of leaving finalization blocked', async () => {
  const harness = commandHarness();
  const result = await requestWorkshopFinalization(
    'workshop-1',
    transition({ complete: true, expiresAt: 119_000 }),
    harness.commands,
    keyFactory,
    120_000,
  );

  assert.equal(result.state, 'requested');
  assert.deepEqual(harness.calls, ['cancel', 'request']);
  assert.equal(harness.requested[0]?.complete, true);
});

test('getPendingTransitionTeams returns exact teams still pending from requiredTeams and acknowledgedTeams', () => {
  assert.deepEqual(
    getPendingTransitionTeams(transition({
      requiredTeams: ['Agua', 'Aire', 'Fuego'],
      acknowledgedTeams: ['Agua', 'Fuego'],
      requiredAcks: 3,
      receivedAcks: 2,
    })),
    ['Aire'],
  );
  assert.deepEqual(
    getPendingTransitionTeams(transition({
      requiredTeams: ['Agua', 'Aire'],
      acknowledgedTeams: ['Agua', 'Aire'],
    })),
    [],
  );
});

test('getPendingTransitionTeams falls back to legacy ack arrays and ignores non-requested transitions', () => {
  assert.deepEqual(
    getPendingTransitionTeams(transition({
      requiredAcks: ['Fuego', 'Tierra'],
      receivedAcks: ['Fuego'],
    })),
    ['Tierra'],
  );
  assert.deepEqual(
    getPendingTransitionTeams(transition({
      state: 'committed',
      requiredTeams: ['Agua', 'Aire'],
      acknowledgedTeams: ['Agua'],
    })),
    [],
  );
  assert.deepEqual(getPendingTransitionTeams(null), []);
  assert.deepEqual(getPendingTransitionTeams(transition({ requiredAcks: 2, receivedAcks: 1 })), []);
});

test('formatRemainingSeconds renders mm:ss countdown and clamps expired or invalid deadlines', () => {
  assert.equal(formatRemainingSeconds(195_000, 100_000), '01:35');
  assert.equal(formatRemainingSeconds(220_000, 100_000), '02:00');
  assert.equal(formatRemainingSeconds(105_000, 100_000), '00:05');
  assert.equal(formatRemainingSeconds(100_500, 100_000), '00:01');
  assert.equal(formatRemainingSeconds(100_000, 100_000), '00:00');
  assert.equal(formatRemainingSeconds(90_000, 100_000), '00:00');
  assert.equal(formatRemainingSeconds(Number.NaN, 100_000), '00:00');
});

test('isTransitionTeamOffline detects stale (>60s), missing, or expired sessions', () => {
  const now = 200_000;
  assert.equal(
    isTransitionTeamOffline('Aire', [participantSession({ team: 'Aire', lastSeenAt: 140_000, expiresAt: 300_000 })], now),
    false,
  );
  assert.equal(
    isTransitionTeamOffline('Aire', [participantSession({ team: 'Aire', lastSeenAt: 139_999, expiresAt: 300_000 })], now),
    true,
  );
  assert.equal(
    isTransitionTeamOffline('Aire', [participantSession({ team: 'Aire', lastSeenAt: 190_000, expiresAt: 199_000 })], now),
    true,
  );
  assert.equal(
    isTransitionTeamOffline('Aire', [participantSession({ team: 'Aire', status: 'expired', lastSeenAt: 195_000 })], now),
    true,
  );
  assert.equal(isTransitionTeamOffline('Aire', [], now), true);
});

test('shouldAutoCommitAfterOfflineDrop triggers after 15s when all pending teams are offline >60s', () => {
  const requestedAt = 100_000;
  const activeTransition = transition({
    requestedAt,
    expiresAt: 220_000,
    requiredTeams: ['Agua', 'Aire'],
    acknowledgedTeams: ['Agua'],
  });
  const sessions = [
    participantSession({ id: 'p-agua', team: 'Agua', lastSeenAt: 115_000, expiresAt: 400_000 }),
    participantSession({ id: 'p-aire', team: 'Aire', lastSeenAt: 50_000, expiresAt: 400_000 }),
  ];

  // Before 15s elapsed -> false even though Aire is offline >60s
  assert.equal(shouldAutoCommitAfterOfflineDrop(activeTransition, sessions, 114_999), false);

  // At 15s elapsed (now = 115_000, Aire lastSeenAt = 50_000 -> 65s stale) -> true
  assert.equal(shouldAutoCommitAfterOfflineDrop(activeTransition, sessions, 115_000), true);
});

test('shouldAutoCommitAfterOfflineDrop stays false if any pending team is still online', () => {
  const activeTransition = transition({
    requestedAt: 100_000,
    expiresAt: 220_000,
    requiredTeams: ['Agua', 'Aire', 'Fuego'],
    acknowledgedTeams: ['Agua'],
  });
  const sessions = [
    participantSession({ id: 'p-aire', team: 'Aire', lastSeenAt: 30_000, expiresAt: 400_000 }),
    participantSession({ id: 'p-fuego', team: 'Fuego', lastSeenAt: 120_000, expiresAt: 400_000 }),
  ];

  assert.equal(shouldAutoCommitAfterOfflineDrop(activeTransition, sessions, 150_000), false);
});

test('shouldAutoCommitAfterOfflineDrop allows auto-commit when deadline expired or pending session is missing', () => {
  const expiredTransition = transition({
    requestedAt: 0,
    expiresAt: 200_000,
    requiredTeams: ['Agua', 'Aire'],
    acknowledgedTeams: ['Agua'],
  });

  assert.equal(shouldAutoCommitAfterOfflineDrop(expiredTransition, [], 200_001), true);
  assert.equal(
    shouldAutoCommitAfterOfflineDrop(
      transition({
        requestedAt: 100_000,
        expiresAt: 220_000,
        requiredTeams: ['Agua'],
        acknowledgedTeams: ['Agua'],
      }),
      [],
      150_000,
    ),
    false,
  );
  assert.equal(
    shouldAutoCommitAfterOfflineDrop(
      transition({
        state: 'committed',
        requestedAt: 100_000,
        expiresAt: 220_000,
        requiredTeams: ['Aire'],
        acknowledgedTeams: [],
      }),
      [],
      150_000,
    ),
    false,
  );
});
