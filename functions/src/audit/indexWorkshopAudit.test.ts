import assert from 'node:assert/strict';
import test from 'node:test';
import { Timestamp } from 'firebase-admin/firestore';
import {
  INDEXED_ACTIONS,
  buildIndexedWorkshopAuditEvent,
  reasonForAction,
  resolveActorAttribution,
  resolveMemberLookupUid,
  stateForAction,
} from './indexWorkshopAudit.js';

const CREATED_AT = Timestamp.fromMillis(Date.UTC(2026, 11, 2, 16, 30, 0));

test('indexes all 15 workshop lifecycle, transition, control and report actions', () => {
  const expectedActions = [
    'workshop.created',
    'workshop.resumed',
    'workshop.phaseChanged',
    'workshop.selectionReset',
    'workshop.completed',
    'workshop.archived',
    'workshop.deleted',
    'workshop.restored',
    'workshop.transitionCommitted',
    'workshop.transitionCancelled',
    'workshop.controlUpdated',
    'report.generated',
    'report.artifacts_generated',
    'report.editorial_updated',
    'report.published',
  ];

  assert.equal(INDEXED_ACTIONS.size, expectedActions.length);
  for (const action of expectedActions) {
    assert.equal(INDEXED_ACTIONS.has(action), true, action);
  }
  assert.equal(INDEXED_ACTIONS.has('participant.heartbeat'), false);
  assert.equal(INDEXED_ACTIONS.has('workshop.transitionRequested'), false);
});

test('computes states and reasons for committed phase and completion transitions', () => {
  assert.deepEqual(
    stateForAction('workshop.transitionCommitted', {
      kind: 'phase',
      previousPhase: 'Calcinar',
      targetPhase: 'Diluir',
    }),
    {
      previousState: { phase: 'Calcinar' },
      newState: { phase: 'Diluir' },
    },
  );
  assert.deepEqual(
    stateForAction('workshop.transitionCommitted', {
      kind: 'phase',
      targetPhase: 'Conjugar',
    }),
    {
      previousState: null,
      newState: { phase: 'Conjugar' },
    },
  );
  assert.deepEqual(
    stateForAction('workshop.transitionCommitted', {
      kind: 'complete',
    }),
    {
      previousState: { status: 'active' },
      newState: { status: 'completed' },
    },
  );

  assert.equal(
    reasonForAction('workshop.transitionCommitted', {
      kind: 'complete',
      override: false,
    }),
    null,
  );
  assert.equal(
    reasonForAction('workshop.transitionCommitted', {
      kind: 'phase',
      override: true,
      overrideReason: 'Equipo Tierra sin conexión',
    }),
    'Equipo Tierra sin conexión',
  );
  assert.equal(
    reasonForAction('workshop.transitionCommitted', {
      kind: 'complete',
      override: false,
      staleDroppedTeams: ['Tierra', 'Aire'],
    }),
    'Equipos desconectados omitidos: Tierra, Aire',
  );
  assert.equal(
    reasonForAction('workshop.transitionCommitted', {
      kind: 'complete',
      override: true,
      overrideReason: 'Cierre autorizado por sala',
      staleDroppedTeams: 'Agua,Fuego',
    }),
    'Cierre autorizado por sala · Equipos desconectados omitidos: Agua, Fuego',
  );
  assert.equal(
    reasonForAction('workshop.transitionCommitted', {
      kind: 'complete',
      override: true,
      pendingTeams: 'Fuego',
    }),
    'Transición forzada (equipos pendientes: Fuego)',
  );
});

test('computes states and reasons for transition cancellations, controls and report lifecycle', () => {
  assert.deepEqual(
    stateForAction('workshop.transitionCancelled', { reason: 'Tiempo agotado' }),
    {
      previousState: { status: 'active' },
      newState: { status: 'active' },
    },
  );
  assert.equal(
    reasonForAction('workshop.transitionCancelled', { reason: 'Tiempo agotado' }),
    'Tiempo agotado',
  );

  assert.deepEqual(
    stateForAction('workshop.controlUpdated', { sublimarDefenseUnlocked: true }),
    {
      previousState: null,
      newState: { sublimarDefenseUnlocked: true },
    },
  );
  assert.deepEqual(
    stateForAction('workshop.controlUpdated', { sublimarDefenseUnlocked: false }),
    {
      previousState: null,
      newState: { sublimarDefenseUnlocked: false },
    },
  );

  assert.deepEqual(
    stateForAction('report.artifacts_generated', { reportId: 'rep-1' }),
    {
      previousState: null,
      newState: { reportStatus: 'draft' },
    },
  );
  assert.deepEqual(
    stateForAction('report.editorial_updated', { reportId: 'rep-1' }),
    {
      previousState: { reportStatus: 'draft' },
      newState: { reportStatus: 'draft' },
    },
  );
});

test('attributes system transitions to requesting facilitator or falls back cleanly to Sistema', () => {
  assert.equal(
    resolveMemberLookupUid('system:auto-transition', { requestedByUid: 'facilitator-1' }),
    'facilitator-1',
  );
  assert.equal(
    resolveMemberLookupUid('system:auto-transition', {}),
    null,
  );
  assert.equal(
    resolveMemberLookupUid('system:transition-timeout', { requestedByUid: '../escape' }),
    null,
  );
  assert.equal(
    resolveMemberLookupUid('facilitator-1', {}),
    'facilitator-1',
  );

  assert.deepEqual(
    resolveActorAttribution('system:auto-transition', {
      firstName: 'Elena',
      lastName: 'Ruiz',
      email: 'elena@gfs.es',
    }),
    { actorName: 'Elena Ruiz', actorEmail: 'elena@gfs.es' },
  );
  assert.deepEqual(
    resolveActorAttribution('system:auto-transition', undefined),
    { actorName: 'Sistema', actorEmail: '' },
  );
  assert.deepEqual(
    resolveActorAttribution('system:transition-timeout', {}),
    { actorName: 'Sistema', actorEmail: '' },
  );
});

test('builds schema v3 indexed organization audit events for transitions and reports without participant data', () => {
  const transitionEvent = buildIndexedWorkshopAuditEvent({
    workshopId: '1234C',
    eventId: 'evt-complete',
    action: 'workshop.transitionCommitted',
    actorId: 'system:auto-transition',
    metadata: {
      kind: 'complete',
      requestedByUid: 'facilitator-1',
      staleDroppedTeams: ['Aire'],
      participantAnswers: 'should-never-appear',
    },
    member: {
      firstName: 'Elena',
      lastName: 'Ruiz',
      email: 'elena@gfs.es',
    },
    createdAt: CREATED_AT,
  });

  assert.deepEqual(transitionEvent, {
    action: 'workshop.transitionCommitted',
    actorId: 'system:auto-transition',
    actorEmail: 'elena@gfs.es',
    actorName: 'Elena Ruiz',
    targetType: 'workshop',
    targetId: '1234C',
    previousState: { status: 'active' },
    newState: { status: 'completed' },
    reason: 'Equipos desconectados omitidos: Aire',
    createdAt: CREATED_AT,
    source: { workshopId: '1234C', eventId: 'evt-complete' },
    schemaVersion: 3,
  });
  assert.equal('participantAnswers' in transitionEvent, false);

  const reportEvent = buildIndexedWorkshopAuditEvent({
    workshopId: '1234C',
    eventId: 'evt-editorial',
    action: 'report.editorial_updated',
    actorId: 'facilitator-1',
    metadata: { reportId: 'report-1234C' },
    member: {
      firstName: 'Elena',
      lastName: 'Ruiz',
      email: 'elena@gfs.es',
    },
    createdAt: CREATED_AT,
  });

  assert.equal(reportEvent.targetType, 'report');
  assert.equal(reportEvent.targetId, 'report-1234C');
  assert.deepEqual(reportEvent.previousState, { reportStatus: 'draft' });
  assert.deepEqual(reportEvent.newState, { reportStatus: 'draft' });
});
