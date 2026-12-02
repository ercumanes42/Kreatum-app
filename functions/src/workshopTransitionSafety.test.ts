import assert from 'node:assert/strict';
import test from 'node:test';
import type { Team } from '../../shared/contracts.js';
import {
  TRANSITION_STALE_DROP_GRACE_MS,
  UNASSIGNED_SLOT_STALE_MS,
  WORKSHOP_TRANSITION_PRESENCE_WINDOW_MS,
  classifyRequestedTransition,
  filterStillPresentPendingTeams,
  findReusableDeviceSlotIndex,
  selectRequiredTransitionTeams,
  type DeviceSlotRecord,
  type DeviceSlotSessionRecord,
  type TransitionParticipantSession,
  type TransitionTeamLease,
} from './workshopTransitionSafety.js';

const NOW = 2_000_000;

const session = (
  id: string,
  team: Team,
  overrides: Partial<TransitionParticipantSession> = {},
): TransitionParticipantSession => ({
  id,
  team,
  status: 'active',
  expiresAtMs: NOW + 5 * 60_000,
  lastSeenAtMs: NOW,
  ...overrides,
});

const lease = (
  team: Team,
  activeParticipantId: string,
  overrides: Partial<TransitionTeamLease> = {},
): TransitionTeamLease => ({
  team,
  exists: true,
  activeParticipantId,
  activeDeviceExpiresAtMs: NOW + 5 * 60_000,
  ...overrides,
});

test('requires only recently present sessions that own the canonical team lease', () => {
  const requiredTeams = selectRequiredTransitionTeams({
    sessions: [
      session('agua-current', 'Agua'),
      session('aire-orphaned', 'Aire'),
    ],
    teamLeases: [
      lease('Agua', 'agua-current'),
      lease('Aire', 'aire-replaced'),
    ],
    nowMs: NOW,
    limit: 4,
  });

  assert.deepEqual(requiredTeams, ['Agua']);
});

test('excludes a closed tab with a valid reconnect lease but stale presence', () => {
  const requiredTeams = selectRequiredTransitionTeams({
    sessions: [
      session('agua-closed', 'Agua', {
        lastSeenAtMs: NOW - WORKSHOP_TRANSITION_PRESENCE_WINDOW_MS - 1,
      }),
      session('aire-current', 'Aire'),
    ],
    teamLeases: [
      lease('Agua', 'agua-closed'),
      lease('Aire', 'aire-current'),
    ],
    nowMs: NOW,
    limit: 4,
  });

  assert.deepEqual(requiredTeams, ['Aire']);
});

test('includes the exact recent-presence boundary and excludes one millisecond beyond it', () => {
  const requiredTeams = selectRequiredTransitionTeams({
    sessions: [
      session('agua-boundary', 'Agua', {
        lastSeenAtMs: NOW - WORKSHOP_TRANSITION_PRESENCE_WINDOW_MS,
      }),
      session('aire-stale', 'Aire', {
        lastSeenAtMs: NOW - WORKSHOP_TRANSITION_PRESENCE_WINDOW_MS - 1,
      }),
    ],
    teamLeases: [
      lease('Agua', 'agua-boundary'),
      lease('Aire', 'aire-stale'),
    ],
    nowMs: NOW,
    limit: 4,
  });

  assert.deepEqual(requiredTeams, ['Agua']);
});

test('returns no required teams when no canonical session is recently present', () => {
  const requiredTeams = selectRequiredTransitionTeams({
    sessions: [session('agua-expired', 'Agua', { expiresAtMs: NOW - 1 })],
    teamLeases: [lease('Agua', 'agua-expired')],
    nowMs: NOW,
    limit: 4,
  });

  assert.deepEqual(requiredTeams, []);
});

test('classifies active, expired and invalid requested-transition deadlines', () => {
  assert.deepEqual(classifyRequestedTransition({
    state: 'requested',
    transitionId: 'transition-active',
    deadlineMs: NOW + 1,
    nowMs: NOW,
  }), { state: 'active' });
  assert.deepEqual(classifyRequestedTransition({
    state: 'requested',
    transitionId: 'transition-expired',
    deadlineMs: NOW,
    nowMs: NOW,
  }), {
    state: 'stale',
    transitionId: 'transition-expired',
    reason: 'deadlineExpired',
  });
  assert.deepEqual(classifyRequestedTransition({
    state: 'requested',
    transitionId: 'transition-invalid',
    deadlineMs: null,
    nowMs: NOW,
  }), {
    state: 'stale',
    transitionId: 'transition-invalid',
    reason: 'invalidDeadline',
  });
});

const activeSlot = (
  participantId: string,
  overrides: Partial<DeviceSlotRecord> = {},
): DeviceSlotRecord => ({
  exists: true,
  participantId,
  expiresAtMs: NOW + 5 * 60_000,
  ...overrides,
});

const slotSession = (
  id: string,
  team: Team | null,
  lastSeenAtMs: number | null,
): DeviceSlotSessionRecord => ({
  id,
  team,
  lastSeenAtMs,
});

test('findReusableDeviceSlotIndex prioritizes own existing slot and empty or expired slots', () => {
  const slots: DeviceSlotRecord[] = [
    activeSlot('p-0'),
    { exists: false, participantId: null, expiresAtMs: null },
    activeSlot('p-self'),
    activeSlot('p-expired', { expiresAtMs: NOW }),
  ];

  assert.equal(findReusableDeviceSlotIndex({
    uid: 'p-self',
    existingSlotIndex: 2,
    slots,
    nowMs: NOW,
  }), 2);

  assert.equal(findReusableDeviceSlotIndex({
    uid: 'p-new',
    existingSlotIndex: null,
    slots,
    nowMs: NOW,
  }), 1);

  assert.equal(findReusableDeviceSlotIndex({
    uid: 'p-new',
    existingSlotIndex: null,
    slots: [
      activeSlot('p-0'),
      activeSlot('p-1'),
      activeSlot('p-2'),
      activeSlot('p-expired', { expiresAtMs: NOW }),
    ],
    nowMs: NOW,
  }), 3);
});

test('findReusableDeviceSlotIndex recycles stale unassigned slots when all four slots are occupied', () => {
  const slots: DeviceSlotRecord[] = [
    activeSlot('p-agua'),
    activeSlot('p-idle-recent-stale'),
    activeSlot('p-idle-oldest'),
    activeSlot('p-aire'),
  ];
  const sessions: DeviceSlotSessionRecord[] = [
    slotSession('p-agua', 'Agua', NOW - 300_000),
    slotSession('p-idle-recent-stale', null, NOW - UNASSIGNED_SLOT_STALE_MS - 1),
    slotSession('p-idle-oldest', null, NOW - UNASSIGNED_SLOT_STALE_MS - 10_000),
    slotSession('p-aire', 'Aire', NOW - 300_000),
  ];

  assert.equal(findReusableDeviceSlotIndex({
    uid: 'p-incoming',
    existingSlotIndex: null,
    slots,
    sessions,
    nowMs: NOW,
  }), 2);

  const nullLastSeenIndex = findReusableDeviceSlotIndex({
    uid: 'p-incoming',
    existingSlotIndex: null,
    slots: [
      activeSlot('p-agua'),
      activeSlot('p-null-heartbeat'),
      activeSlot('p-fuego'),
      activeSlot('p-tierra'),
    ],
    sessions: [
      slotSession('p-agua', 'Agua', NOW - 300_000),
      slotSession('p-null-heartbeat', null, null),
      slotSession('p-fuego', 'Fuego', NOW - 300_000),
      slotSession('p-tierra', 'Tierra', NOW - 300_000),
    ],
    nowMs: NOW,
  });
  assert.equal(nullLastSeenIndex, 1);
});

test('findReusableDeviceSlotIndex protects active unassigned devices and never recycles assigned teams', () => {
  const slots: DeviceSlotRecord[] = [
    activeSlot('p-agua'),
    activeSlot('p-aire'),
    activeSlot('p-fuego'),
    activeSlot('p-unassigned-active'),
  ];

  // Exact 60s heartbeat boundary is still protected.
  assert.equal(findReusableDeviceSlotIndex({
    uid: 'p-incoming',
    existingSlotIndex: null,
    slots,
    sessions: [
      slotSession('p-agua', 'Agua', null),
      slotSession('p-aire', 'Aire', NOW - 600_000),
      slotSession('p-fuego', 'Fuego', NOW - 600_000),
      slotSession('p-unassigned-active', null, NOW - UNASSIGNED_SLOT_STALE_MS),
    ],
    nowMs: NOW,
  }), -1);

  // All four teams assigned -> never recycled even if all have stale/null lastSeenAt.
  assert.equal(findReusableDeviceSlotIndex({
    uid: 'p-incoming',
    existingSlotIndex: null,
    slots: [
      activeSlot('p-agua'),
      activeSlot('p-aire'),
      activeSlot('p-fuego'),
      activeSlot('p-tierra'),
    ],
    sessions: [
      slotSession('p-agua', 'Agua', null),
      slotSession('p-aire', 'Aire', NOW - 999_999),
      slotSession('p-fuego', 'Fuego', NOW - 999_999),
      slotSession('p-tierra', 'Tierra', null),
    ],
    nowMs: NOW,
  }), -1);

  // Slot owner without a session record is never recycled.
  assert.equal(findReusableDeviceSlotIndex({
    uid: 'p-incoming',
    existingSlotIndex: null,
    slots: [
      activeSlot('p-agua'),
      activeSlot('p-aire'),
      activeSlot('p-fuego'),
      activeSlot('p-missing-session'),
    ],
    sessions: [
      slotSession('p-agua', 'Agua', NOW),
      slotSession('p-aire', 'Aire', NOW),
      slotSession('p-fuego', 'Fuego', NOW),
    ],
    nowMs: NOW,
  }), -1);
});

test('filterStillPresentPendingTeams protects offline teams before 15s grace and deadline', () => {
  const evaluation = filterStillPresentPendingTeams({
    requiredTeams: ['Agua', 'Aire'],
    acknowledgedTeams: ['Agua'],
    sessions: [
      session('aire-offline', 'Aire', {
        lastSeenAtMs: NOW - WORKSHOP_TRANSITION_PRESENCE_WINDOW_MS - 5_000,
      }),
    ],
    teamLeases: [lease('Aire', 'aire-offline')],
    transitionRequestedAtMs: NOW - TRANSITION_STALE_DROP_GRACE_MS + 1,
    deadlineMs: NOW + 60_000,
    nowMs: NOW,
  });

  assert.equal(evaluation.canDropOfflineTeams, false);
  assert.deepEqual(evaluation.missingTeams, ['Aire']);
  assert.deepEqual(evaluation.stillPresentMissingTeams, ['Aire']);
  assert.deepEqual(evaluation.staleDroppedTeams, []);
});

test('filterStillPresentPendingTeams drops offline teams after 15s grace while keeping still-online missing teams', () => {
  const evaluation = filterStillPresentPendingTeams({
    requiredTeams: ['Agua', 'Aire', 'Fuego', 'Tierra'],
    acknowledgedTeams: ['Agua'],
    sessions: [
      session('aire-offline', 'Aire', {
        lastSeenAtMs: NOW - WORKSHOP_TRANSITION_PRESENCE_WINDOW_MS - 1,
      }),
      session('fuego-online-boundary', 'Fuego', {
        lastSeenAtMs: NOW - WORKSHOP_TRANSITION_PRESENCE_WINDOW_MS,
      }),
      session('tierra-expired-lease', 'Tierra', { lastSeenAtMs: NOW }),
    ],
    teamLeases: [
      lease('Aire', 'aire-offline'),
      lease('Fuego', 'fuego-online-boundary'),
      lease('Tierra', 'tierra-expired-lease', { activeDeviceExpiresAtMs: NOW }),
    ],
    transitionRequestedAtMs: NOW - TRANSITION_STALE_DROP_GRACE_MS,
    deadlineMs: NOW + 60_000,
    nowMs: NOW,
  });

  assert.equal(evaluation.canDropOfflineTeams, true);
  assert.deepEqual(evaluation.missingTeams, ['Aire', 'Fuego', 'Tierra']);
  assert.deepEqual(evaluation.stillPresentMissingTeams, ['Fuego']);
  assert.deepEqual(evaluation.staleDroppedTeams, ['Aire', 'Tierra']);
});

test('filterStillPresentPendingTeams allows dropping offline teams once deadline is reached', () => {
  const evaluation = filterStillPresentPendingTeams({
    requiredTeams: ['Agua', 'Aire'],
    acknowledgedTeams: ['Agua'],
    sessions: [
      session('aire-offline', 'Aire', {
        lastSeenAtMs: NOW - WORKSHOP_TRANSITION_PRESENCE_WINDOW_MS - 10_000,
      }),
    ],
    teamLeases: [lease('Aire', 'aire-offline')],
    transitionRequestedAtMs: null,
    deadlineMs: NOW,
    nowMs: NOW,
  });

  assert.equal(evaluation.canDropOfflineTeams, true);
  assert.deepEqual(evaluation.stillPresentMissingTeams, []);
  assert.deepEqual(evaluation.staleDroppedTeams, ['Aire']);
});
