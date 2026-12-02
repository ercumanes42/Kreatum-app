import assert from 'node:assert/strict';
import { after, test } from 'node:test';
import { deleteApp, initializeApp, type FirebaseApp } from 'firebase/app';
import {
  connectAuthEmulator,
  createUserWithEmailAndPassword,
  getAuth,
  signInAnonymously,
} from 'firebase/auth';
import {
  collection,
  doc,
  getDoc,
  getDocs,
  setDoc,
  Timestamp,
  updateDoc,
} from 'firebase/firestore';
import {
  connectFunctionsEmulator,
  getFunctions,
  httpsCallable,
} from 'firebase/functions';
import {
  initializeTestEnvironment,
  type RulesTestEnvironment,
} from '@firebase/rules-unit-testing';
import type {
  AckWorkshopTransitionOutput,
  HeartbeatParticipantSessionOutput,
  JoinWorkshopOutput,
  GetReportJobOutput,
  RequestWorkshopTransitionOutput,
  ReconnectParticipantSessionOutput,
  SelectTeamOutput,
} from '../shared/contracts';

const projectId = 'demo-kreatum';
const organizationId = 'org-resilience';
const resilienceTimeoutMs = process.platform === 'win32' ? 900_000 : 240_000;
const apps: FirebaseApp[] = [];
let environment: RulesTestEnvironment | undefined;
import { PHASES } from '../shared/contracts';

const createClient = (name: string) => {
  const app = initializeApp({
    apiKey: 'fake-api-key',
    authDomain: projectId + '.firebaseapp.com',
    projectId,
  }, name);
  apps.push(app);
  const auth = getAuth(app);
  connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
  const functions = getFunctions(app, 'europe-west1');
  connectFunctionsEmulator(functions, '127.0.0.1', 5001);
  return { auth, functions };
};

const call = async <Input, Output>(
  functions: ReturnType<typeof getFunctions>,
  name: string,
  input: Input,
) => httpsCallable<Input, Output>(functions, name)(input).then((result) => result.data);

const key = (operation: string) => operation + '-' + crypto.randomUUID();

after(async () => {
  if (environment) await environment.cleanup();
  await Promise.all(apps.map((app) => deleteApp(app)));
});

test('revalidates team and slot ownership after expiry, takeover and cached recovery', {
  timeout: resilienceTimeoutMs,
}, async () => {
  environment = await initializeTestEnvironment({ projectId });
  const suffix = Date.now().toString(36);
  const workshopId = 'lease-security-' + suffix;
  const orgId = 'lease-security-org-' + suffix;
  const roomCode = ('SEC' + suffix).slice(-10).toUpperCase();
  const clients = Array.from({ length: 5 }, (_, i) => createClient('lease-security-' + suffix + '-' + i));
  const credentials = await Promise.all(clients.map((client) => signInAnonymously(client.auth)));
  const uid = credentials.map((credential) => credential.user.uid);
  const execute = (index: number, name: string, input: Record<string, unknown> = {}) =>
    call<Record<string, unknown>, any>(clients[index].functions, name, {
      workshopId, idempotencyKey: key(name), ...input,
    });
  const expectDenied = (error: unknown) => (error as { code?: string }).code === 'functions/permission-denied';
  const expire = async (index: number, team: string) => environment!.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    const session = doc(db, 'workshops', workshopId, 'participantSessions', uid[index]);
    const slot = String((await getDoc(session)).data()?.deviceSlot);
    const expiresAt = Timestamp.fromMillis(1);
    await updateDoc(session, { expiresAt });
    await updateDoc(doc(db, 'workshops', workshopId, 'participantDeviceSlots', slot), { expiresAt });
    await updateDoc(doc(db, 'workshops', workshopId, 'teams', team), { activeDeviceExpiresAt: expiresAt });
  });
  await environment.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'organizations', orgId), {
      status: 'active', schemaVersion: 3,
      commercial: { status: 'active', validFrom: Timestamp.fromMillis(1), validUntil: null },
    });
    await setDoc(doc(db, 'workshops', workshopId), {
      organizationId: orgId, facilitatorUid: 'fixture-owner', roomCode, status: 'active',
      currentPhase: 'Sublimar', unlockedPhases: ['Sublimar'], schemaVersion: 3,
    });
    await setDoc(doc(db, 'activeRoomCodes', roomCode), { workshopId, organizationId: orgId });
  });
  const teams = ['Agua', 'Aire', 'Fuego', 'Tierra'];
  const selectionKey = key('select-original');
  for (let i = 0; i < 4; i++) {
    await execute(i, 'joinWorkshopByCode', { roomCode });
    await execute(i, 'selectTeam', { team: teams[i], ...(i === 0 ? { idempotencyKey: selectionKey } : {}) });
  }
  const originalAttack = await execute(0, 'submitWorkshopAttack', { toTeam: 'Fuego', content: 'Original' });
  const incomingAttack = await execute(2, 'submitWorkshopAttack', { toTeam: 'Agua', content: 'Incoming' });
  const recoveryKey = key('cached-recovery');
  await execute(0, 'reconnectParticipantSession', { team: 'Agua', idempotencyKey: recoveryKey });
  await expire(0, 'Agua');
  await execute(4, 'joinWorkshopByCode', { roomCode });
  await execute(4, 'selectTeam', { team: 'Agua' });
  await assert.rejects(execute(0, 'joinWorkshopByCode', { roomCode }),
    (error: unknown) => (error as { code?: string }).code === 'functions/resource-exhausted');
  await assert.rejects(execute(0, 'reconnectParticipantSession', { team: 'Agua', idempotencyKey: recoveryKey }));
  await expire(1, 'Aire');
  // Isolate team ownership: A has a live session and own live slot, but its stale
  // session still names Agua, which now belongs to B. Do not rejoin/clean it yet.
  await environment.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    const releasedSession = await getDoc(doc(db, 'workshops', workshopId, 'participantSessions', uid[1]));
    const deviceSlot = releasedSession.data()?.deviceSlot;
    const expiresAt = Timestamp.fromMillis(Date.now() + 60_000);
    await updateDoc(doc(db, 'workshops', workshopId, 'participantDeviceSlots', String(deviceSlot)), {
      participantId: uid[0], expiresAt,
    });
    await updateDoc(doc(db, 'workshops', workshopId, 'participantSessions', uid[0]), {
      status: 'active', team: 'Agua', deviceSlot, expiresAt,
    });
    assert.equal((await getDoc(doc(db, 'workshops', workshopId, 'teams', 'Agua'))).data()?.activeParticipantId, uid[4]);
  });
  await assert.rejects(execute(0, 'submitWorkshopAttack', { toTeam: 'Fuego', content: 'Stale team forbidden' }), expectDenied);
  await assert.rejects(execute(0, 'updateWorkshopAttack', { attackId: originalAttack.attackId, content: 'Stale team forbidden' }), expectDenied);
  await assert.rejects(execute(0, 'deleteWorkshopAttack', { attackId: originalAttack.attackId }), expectDenied);
  await assert.rejects(execute(0, 'saveWorkshopDefense', { attackId: incomingAttack.attackId, content: 'Stale team forbidden' }), expectDenied);
  const rejoined = await execute(0, 'joinWorkshopByCode', { roomCode });
  assert.equal(rejoined.team, null);
  await assert.rejects(execute(0, 'submitWorkshopAttack', { toTeam: 'Fuego', content: 'Forbidden' }), expectDenied);
  await assert.rejects(execute(0, 'updateWorkshopAttack', { attackId: originalAttack.attackId, content: 'Forbidden' }), expectDenied);
  await assert.rejects(execute(0, 'deleteWorkshopAttack', { attackId: originalAttack.attackId }), expectDenied);
  await assert.rejects(execute(0, 'saveWorkshopDefense', { attackId: incomingAttack.attackId, content: 'Forbidden' }), expectDenied);
  await assert.rejects(execute(0, 'selectTeam', { team: 'Agua', idempotencyKey: selectionKey }));
  await execute(0, 'selectTeam', { team: 'Aire' });
  const ownRejoin = await execute(0, 'joinWorkshopByCode', { roomCode });
  assert.equal(ownRejoin.team, 'Aire');
  await execute(0, 'heartbeatParticipantSession');
  await environment.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    const slots = await getDocs(collection(db, 'workshops', workshopId, 'participantDeviceSlots'));
    assert.equal(slots.size, 4);
    assert.equal(new Set(slots.docs.map((slot) => slot.data().participantId)).size, 4);
    assert.equal((await getDoc(doc(db, 'workshops', workshopId, 'teams', 'Agua'))).data()?.activeParticipantId, uid[4]);
    assert.equal((await getDoc(doc(db, 'workshops', workshopId, 'attacks', originalAttack.attackId))).data()?.content, 'Original');
  });
  // A cached recovery may not restore access after all device slots are reassigned.
  const currentRecoveryKey = key('cached-own-team');
  await execute(0, 'reconnectParticipantSession', { team: 'Aire', idempotencyKey: currentRecoveryKey });
  await environment.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    const session = await getDoc(doc(db, 'workshops', workshopId, 'participantSessions', uid[0]));
    await updateDoc(doc(db, 'workshops', workshopId, 'participantDeviceSlots', String(session.data()?.deviceSlot)), {
      participantId: uid[1], expiresAt: Timestamp.fromMillis(Date.now() + 60_000),
    });
  });
  await assert.rejects(execute(0, 'reconnectParticipantSession', { team: 'Aire', idempotencyKey: currentRecoveryKey }),
    (error: unknown) => (error as { code?: string }).code === 'functions/resource-exhausted');
  await assert.rejects(execute(0, 'submitWorkshopAttack', { toTeam: 'Fuego', content: 'Forbidden' }), expectDenied);
});

test('freezes participant commands and cached results after ACK until transition cancellation', {
  timeout: resilienceTimeoutMs,
}, async () => {
  environment = await initializeTestEnvironment({ projectId });
  const suffix = Date.now().toString(36);
  const workshopId = 'ack-security-' + suffix;
  const orgId = 'ack-security-org-' + suffix;
  const roomCode = ('ACK' + suffix).slice(-10).toUpperCase();
  const owner = createClient('ack-owner-' + suffix);
  const ownerCredential = await createUserWithEmailAndPassword(owner.auth, 'ack-' + suffix + '@gfs.es', 'Fixture-Password-123!');
  const clients = [createClient('ack-a-' + suffix), createClient('ack-b-' + suffix)];
  await Promise.all(clients.map((client) => signInAnonymously(client.auth)));
  const execute = (index: number, name: string, input: Record<string, unknown> = {}) =>
    call<Record<string, unknown>, any>(clients[index].functions, name, {
      workshopId, idempotencyKey: key(name), ...input,
    });
  await environment.withSecurityRulesDisabled(async (context) => {
    const db = context.firestore();
    await setDoc(doc(db, 'organizations', orgId), {
      status: 'active', schemaVersion: 3,
      commercial: { status: 'active', validFrom: Timestamp.fromMillis(1), validUntil: null },
    });
    await setDoc(doc(db, 'organizations', orgId, 'members', ownerCredential.user.uid), {
      role: 'owner', status: 'active', schemaVersion: 3,
    });
    await setDoc(doc(db, 'workshops', workshopId), {
      organizationId: orgId, facilitatorUid: ownerCredential.user.uid, roomCode, status: 'active',
      currentPhase: 'Sublimar', unlockedPhases: ['Sublimar'], schemaVersion: 3,
    });
    await setDoc(doc(db, 'activeRoomCodes', roomCode), { workshopId, organizationId: orgId });
  });
  for (let index = 0; index < 2; index++) {
    await execute(index, 'joinWorkshopByCode', { roomCode });
    await execute(index, 'selectTeam', { team: index === 0 ? 'Agua' : 'Fuego' });
  }
  const incoming = await execute(1, 'submitWorkshopAttack', { toTeam: 'Agua', content: 'Incoming' });
  const disposable = await execute(0, 'submitWorkshopAttack', { toTeam: 'Fuego', content: 'Disposable' });
  const transition = await call<any, RequestWorkshopTransitionOutput>(owner.functions, 'requestWorkshopTransition', {
    workshopId, targetPhase: 'Fermentar', idempotencyKey: key('ack-transition'),
  });
  assert.equal(transition.requiredAcks, 2);
  const cacheKeys = { submit: key('before-ack-submit'), update: key('before-ack-update'), delete: key('before-ack-delete'), defense: key('before-ack-defense') };
  // Pending alone does not block the last save: every command succeeds before A acknowledges.
  const outgoing = await execute(0, 'submitWorkshopAttack', {
    toTeam: 'Fuego', content: 'Before ACK', idempotencyKey: cacheKeys.submit,
  });
  await execute(0, 'updateWorkshopAttack', { attackId: outgoing.attackId, content: 'Saved before ACK', idempotencyKey: cacheKeys.update });
  await execute(0, 'deleteWorkshopAttack', { attackId: disposable.attackId, idempotencyKey: cacheKeys.delete });
  await execute(0, 'saveWorkshopDefense', { attackId: incoming.attackId, content: 'Saved defense', idempotencyKey: cacheKeys.defense });
  const ack = await execute(0, 'acknowledgeWorkshopTransition', { transitionId: transition.transitionId });
  assert.equal(ack.receivedAcks, 1);
  assert.notEqual(ack.state, 'committed');
  const blockedCommands = [
    ['submitWorkshopAttack', { toTeam: 'Fuego', content: 'Before ACK', idempotencyKey: cacheKeys.submit }],
    ['updateWorkshopAttack', { attackId: outgoing.attackId, content: 'Saved before ACK', idempotencyKey: cacheKeys.update }],
    ['deleteWorkshopAttack', { attackId: disposable.attackId, idempotencyKey: cacheKeys.delete }],
    ['saveWorkshopDefense', { attackId: incoming.attackId, content: 'Saved defense', idempotencyKey: cacheKeys.defense }],
  ] as const;
  for (const [name, input] of blockedCommands) {
    const isFrozen = (error: unknown) => (error as { code?: string }).code === 'functions/failed-precondition';
    await assert.rejects(execute(0, name, input), isFrozen);
    await assert.rejects(execute(0, name, { ...input, idempotencyKey: key('after-ack') }), isFrozen);
  }
  await call(owner.functions, 'cancelWorkshopTransition', {
    workshopId, transitionId: transition.transitionId, reason: 'Test cancellation', idempotencyKey: key('cancel-ack-transition'),
  });
  const resumed = await execute(0, 'submitWorkshopAttack', { toTeam: 'Fuego', content: 'After cancellation' });
  await execute(0, 'updateWorkshopAttack', { attackId: resumed.attackId, content: 'Allowed again' });
  await execute(0, 'deleteWorkshopAttack', { attackId: resumed.attackId });
  await execute(0, 'saveWorkshopDefense', { attackId: incoming.attackId, content: 'Allowed again' });
});

test('protects device leases and commits only server-confirmed team saves', {
  timeout: resilienceTimeoutMs,
}, async () => {
  environment = await initializeTestEnvironment({ projectId });
  const owner = createClient('resilience-owner-' + Date.now());
  const secondOwner = createClient('resilience-second-owner-' + Date.now());
  const ownerCredential = await createUserWithEmailAndPassword(
    owner.auth,
    'resilience-owner-' + Date.now() + '@gfs.es',
    'Kreatum-Resilience-123!',
  );
  const secondOwnerCredential = await createUserWithEmailAndPassword(
    secondOwner.auth,
    'resilience-second-' + Date.now() + '@gfs.es',
    'Kreatum-Resilience-123!',
  );

  await environment.withSecurityRulesDisabled(async (context) => {
    const firestore = context.firestore();
    await setDoc(doc(firestore, 'organizations', organizationId), {
      name: 'KREATUM Resilience',
      status: 'active',
      commercial: {
        status: 'active',
        validFrom: Timestamp.fromMillis(Date.now() - 60_000),
        validUntil: null,
        includedWorkshops: 10,
        additionalWorkshops: 0,
        consumedWorkshops: 0,
      },
      schemaVersion: 3,
    });
    await Promise.all([
      setDoc(
        doc(firestore, 'organizations', organizationId, 'members', ownerCredential.user.uid),
        { role: 'owner', status: 'active', schemaVersion: 3 },
      ),
      setDoc(
        doc(firestore, 'organizations', organizationId, 'members', secondOwnerCredential.user.uid),
        { role: 'owner', status: 'active', schemaVersion: 3 },
      ),
    ]);
  });

  const created = await call<any, { workshopId: string; roomCode: string }>(
    owner.functions,
    'createWorkshop',
    {
      organizationId,
      client: 'Empresa piloto',
      facilitator: 'GFS',
      challenge: 'Prueba anti-freeze',
      customCode: 'SAFE42',
      idempotencyKey: key('create'),
    },
  );

  const participantClients = Array.from({ length: 4 }, (_, index) =>
    createClient('resilience-participant-' + index + '-' + Date.now()));
  const participantCredentials = await Promise.all(
    participantClients.map((client) => signInAnonymously(client.auth)),
  );
  const teams = ['Agua', 'Aire', 'Fuego', 'Tierra'] as const;
  const refreshParticipantPresence = async (
    lastSeenAtByTeam: Partial<Record<(typeof teams)[number], number>> = {},
  ) => {
    const presenceNow = Date.now();
    const leaseUntil = Timestamp.fromMillis(presenceNow + 5 * 60_000);
    await environment!.withSecurityRulesDisabled(async (context) => {
      const firestore = context.firestore();
      await Promise.all(participantCredentials.flatMap((credential, index) => {
        const team = teams[index];
        return [
          updateDoc(
            doc(
              firestore,
              'workshops',
              created.workshopId,
              'participantSessions',
              credential.user.uid,
            ),
            {
              status: 'active',
              expiresAt: leaseUntil,
              lastSeenAt: Timestamp.fromMillis(lastSeenAtByTeam[team] ?? presenceNow),
            },
          ),
          setDoc(
            doc(firestore, 'workshops', created.workshopId, 'teams', team),
            {
              activeParticipantId: credential.user.uid,
              activeDeviceExpiresAt: leaseUntil,
            },
            { merge: true },
          ),
        ];
      }));
    });
  };

  const firstJoin = await call<any, JoinWorkshopOutput>(
    participantClients[0].functions,
    'joinWorkshopByCode',
    { roomCode: created.roomCode, idempotencyKey: key('join-agua') },
  );
  assert.equal(firstJoin.team, null);
  const firstSelection = await call<any, SelectTeamOutput>(
    participantClients[0].functions,
    'selectTeam',
    { workshopId: created.workshopId, team: 'Agua', idempotencyKey: key('select-agua') },
  );
  assert.equal(firstSelection.team, 'Agua');

  await call(participantClients[1].functions, 'joinWorkshopByCode', {
    roomCode: created.roomCode,
    idempotencyKey: key('join-second-device'),
  });
  await assert.rejects(
    call(participantClients[1].functions, 'selectTeam', {
      workshopId: created.workshopId,
      team: 'Agua',
      idempotencyKey: key('occupied-agua'),
    }),
    (error: { code?: string }) => error.code === 'functions/already-exists',
  );
  await call(participantClients[1].functions, 'selectTeam', {
    workshopId: created.workshopId,
    team: 'Aire',
    idempotencyKey: key('select-aire'),
  });

  for (let index = 2; index < participantClients.length; index += 1) {
    await call(participantClients[index].functions, 'joinWorkshopByCode', {
      roomCode: created.roomCode,
      idempotencyKey: key('join-' + teams[index]),
    });
    await call(participantClients[index].functions, 'selectTeam', {
      workshopId: created.workshopId,
      team: teams[index],
      idempotencyKey: key('select-' + teams[index]),
    });
  }

  const fifthDevice = createClient('resilience-fifth-' + Date.now());
  await signInAnonymously(fifthDevice.auth);
  await assert.rejects(
    call(fifthDevice.functions, 'joinWorkshopByCode', {
      roomCode: created.roomCode,
      idempotencyKey: key('fifth-device'),
    }),
    (error: { code?: string }) => error.code === 'functions/resource-exhausted',
  );

  await environment.withSecurityRulesDisabled(async (context) => {
    const firestore = context.firestore();
    const sessionRef = doc(
      firestore,
      'workshops',
      created.workshopId,
      'participantSessions',
      participantCredentials[0].user.uid,
    );
    const sessionSnapshot = await getDoc(sessionRef);
    const slotId = String(sessionSnapshot.data()?.deviceSlot);
    const expiredAt = Timestamp.fromMillis(Date.now() - 1_000);
    await Promise.all([
      updateDoc(sessionRef, { status: 'active', expiresAt: expiredAt }),
      updateDoc(
        doc(firestore, 'workshops', created.workshopId, 'participantDeviceSlots', slotId),
        { expiresAt: expiredAt },
      ),
      setDoc(
        doc(firestore, 'workshops', created.workshopId, 'teams', 'Agua'),
        { perspectives: ['Dato conservado'], activeDeviceExpiresAt: expiredAt },
        { merge: true },
      ),
    ]);
  });

  const reconnected = await call<any, ReconnectParticipantSessionOutput>(
    participantClients[0].functions,
    'reconnectParticipantSession',
    {
      workshopId: created.workshopId,
      team: 'Agua',
      idempotencyKey: key('reconnect-agua-expired'),
    },
  );
  assert.equal(reconnected.team, 'Agua');
  assert.equal(reconnected.currentPhase, PHASES[0]);
  assert.ok(reconnected.unlockedPhases.includes(PHASES[0]));
  let preservedPerspectives: unknown;
  await environment.withSecurityRulesDisabled(async (context) => {
    const preservedTeam = await getDoc(
      doc(context.firestore(), 'workshops', created.workshopId, 'teams', 'Agua'),
    );
    preservedPerspectives = preservedTeam.data()?.perspectives;
  });
  assert.deepEqual(preservedPerspectives, ['Dato conservado']);
  const heartbeat = await call<any, HeartbeatParticipantSessionOutput>(
    participantClients[0].functions,
    'heartbeatParticipantSession',
    { workshopId: created.workshopId },
  );
  assert.equal(heartbeat.team, 'Agua');
  assert.ok(heartbeat.expiresAt > Date.now());
  await environment.withSecurityRulesDisabled(async (context) => {
    const firestore = context.firestore();
    const participantUid = participantCredentials[0].user.uid;
    const sessionRef = doc(firestore, 'workshops', created.workshopId, 'participantSessions', participantUid);
    const sessionSnapshot = await getDoc(sessionRef);
    const slotId = String(sessionSnapshot.data()?.deviceSlot);
    const expiredAt = Timestamp.fromMillis(Date.now() - 1_000);
    const occupiedUntil = Timestamp.fromMillis(Date.now() + 5 * 60_000);
    await Promise.all([
      updateDoc(sessionRef, { expiresAt: expiredAt }),
      updateDoc(doc(firestore, 'workshops', created.workshopId, 'participantDeviceSlots', slotId), {
        expiresAt: expiredAt,
      }),
      setDoc(doc(firestore, 'workshops', created.workshopId, 'teams', 'Agua'), {
        activeParticipantId: participantCredentials[1].user.uid,
        activeDeviceExpiresAt: occupiedUntil,
      }, { merge: true }),
    ]);
  });
  await assert.rejects(
    call(participantClients[0].functions, 'reconnectParticipantSession', {
      workshopId: created.workshopId,
      team: 'Agua',
      idempotencyKey: key('reconnect-occupied'),
    }),
    (error: { code?: string }) => error.code === 'functions/already-exists',
  );
  await environment.withSecurityRulesDisabled(async (context) => {
    const firestore = context.firestore();
    const participantUid = participantCredentials[0].user.uid;
    const sessionRef = doc(firestore, 'workshops', created.workshopId, 'participantSessions', participantUid);
    const sessionSnapshot = await getDoc(sessionRef);
    const slotId = String(sessionSnapshot.data()?.deviceSlot);
    const teamRef = doc(firestore, 'workshops', created.workshopId, 'teams', 'Agua');
    assert.equal((await getDoc(teamRef)).data()?.activeParticipantId, participantCredentials[1].user.uid);
    const restoredUntil = Timestamp.fromMillis(Date.now() + 5 * 60_000);
    await Promise.all([
      updateDoc(sessionRef, { status: 'active', expiresAt: restoredUntil }),
      setDoc(doc(firestore, 'workshops', created.workshopId, 'participantDeviceSlots', slotId), {
        participantId: participantUid,
        expiresAt: restoredUntil,
      }, { merge: true }),
      setDoc(teamRef, {
        activeParticipantId: participantUid,
        activeDeviceExpiresAt: restoredUntil,
      }, { merge: true }),
    ]);
  });

  await assert.rejects(
    call(fifthDevice.functions, 'reconnectParticipantSession', {
      workshopId: created.workshopId,
      team: 'Agua',
      idempotencyKey: key('reconnect-new-identity'),
    }),
    (error: { code?: string }) => error.code === 'functions/permission-denied',
  );
  await refreshParticipantPresence();
  const concurrentRequests = await Promise.allSettled([
    call<any, RequestWorkshopTransitionOutput>(
      owner.functions,
      'requestWorkshopTransition',
      {
        workshopId: created.workshopId,
        targetPhase: 'Calcinar',
        idempotencyKey: key('transition-owner-a'),
      },
    ),
    call<any, RequestWorkshopTransitionOutput>(
      secondOwner.functions,
      'requestWorkshopTransition',
      {
        workshopId: created.workshopId,
        targetPhase: 'Calcinar',
        idempotencyKey: key('transition-owner-b'),
      },
    ),
  ]);
  assert.equal(concurrentRequests.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(concurrentRequests.filter((result) => result.status === 'rejected').length, 1);
  const requested = concurrentRequests.find(
    (result): result is PromiseFulfilledResult<RequestWorkshopTransitionOutput> =>
      result.status === 'fulfilled',
  )!.value;
  assert.equal(requested.requiredAcks, 4);
  assert.equal(requested.receivedAcks, 0);

  await assert.rejects(
    call(owner.functions, 'commitWorkshopTransition', {
      workshopId: created.workshopId,
      transitionId: requested.transitionId,
      idempotencyKey: key('commit-too-early'),
    }),
    (error: { code?: string }) => error.code === 'functions/failed-precondition',
  );

  let finalAckState = '';
  for (let index = 0; index < participantClients.length; index += 1) {
    const proof = 'late-write-' + teams[index];
    await environment.withSecurityRulesDisabled(async (context) => {
      await updateDoc(
        doc(context.firestore(), 'workshops', created.workshopId, 'teams', teams[index]),
        {
          perspectives: [proof],
          revision: index + 2,
          updatedAt: new Date(),
        },
      );
    });
    const ack = await call<any, AckWorkshopTransitionOutput>(
      participantClients[index].functions,
      'acknowledgeWorkshopTransition',
      {
        workshopId: created.workshopId,
        transitionId: requested.transitionId,
        idempotencyKey: key('ack-' + teams[index]),
      },
    );
    assert.equal(ack.receivedAcks, index + 1);
    finalAckState = ack.state;
  }
  assert.equal(finalAckState, 'committed');

  const committed = await call<any, { state: string }>(
    owner.functions,
    'commitWorkshopTransition',
    {
      workshopId: created.workshopId,
      transitionId: requested.transitionId,
      idempotencyKey: key('commit-safe'),
    },
  );
  assert.equal(committed.state, 'committed');

  await environment.withSecurityRulesDisabled(async (context) => {
    const firestore = context.firestore();
    const workshop = await getDoc(doc(firestore, 'workshops', created.workshopId));
    assert.equal(workshop.data()?.currentPhase, 'Calcinar');
    for (const team of teams) {
      const teamDocument = await getDoc(
        doc(firestore, 'workshops', created.workshopId, 'teams', team),
      );
      assert.deepEqual(teamDocument.data()?.perspectives, ['late-write-' + team]);
      assert.equal(teamDocument.data()?.transitionAckId, requested.transitionId);
    }
  });

  await refreshParticipantPresence();
  const cancellable = await call<any, RequestWorkshopTransitionOutput>(
    secondOwner.functions,
    'requestWorkshopTransition',
    {
      workshopId: created.workshopId,
      targetPhase: 'Diluir',
      idempotencyKey: key('transition-cancel'),
    },
  );
  const cancelled = await call<any, { state: string }>(
    owner.functions,
    'cancelWorkshopTransition',
    {
      workshopId: created.workshopId,
      transitionId: cancellable.transitionId,
      reason: 'Prueba controlada de cancelación',
      idempotencyKey: key('cancel'),
    },
  );
  assert.equal(cancelled.state, 'cancelled');

  await refreshParticipantPresence();
  const overrideRequest = await call<any, RequestWorkshopTransitionOutput>(
    owner.functions,
    'requestWorkshopTransition',
    {
      workshopId: created.workshopId,
      targetPhase: 'Diluir',
      idempotencyKey: key('transition-override'),
    },
  );
  await call(owner.functions, 'commitWorkshopTransition', {
    workshopId: created.workshopId,
    transitionId: overrideRequest.transitionId,
    overrideReason: 'Continuidad operativa aprobada durante la prueba',
    idempotencyKey: key('override'),
  });

  await environment.withSecurityRulesDisabled(async (context) => {
    const firestore = context.firestore();
    const workshop = await getDoc(doc(firestore, 'workshops', created.workshopId));
    assert.equal(workshop.data()?.currentPhase, 'Diluir');
    assert.deepEqual(
      new Set(workshop.data()?.transition?.override?.pendingTeams),
      new Set(teams),
    );
    const audit = await getDocs(
      collection(firestore, 'workshops', created.workshopId, 'auditEvents'),
    );
    assert.ok(audit.docs.some((event) => (
      event.data().action === 'workshop.transitionCommitted'
      && event.data().metadata?.override === true
    )));
    for (let index = 0; index < participantCredentials.length; index += 1) {
      const session = await getDoc(doc(
        firestore,
        'workshops',
        created.workshopId,
        'participantSessions',
        participantCredentials[index].user.uid,
      ));
      assert.equal(session.data()?.team, teams[index]);
    }
  });

  await refreshParticipantPresence();
  const expiringTransition = await call<any, RequestWorkshopTransitionOutput>(
    owner.functions,
    'requestWorkshopTransition',
    {
      workshopId: created.workshopId,
      targetPhase: 'Conjugar',
      idempotencyKey: key('transition-expiring'),
    },
  );
  await environment.withSecurityRulesDisabled(async (context) => {
    await updateDoc(doc(context.firestore(), 'workshops', created.workshopId), {
      'transition.deadline': Timestamp.fromMillis(Date.now() - 1_000),
      transitionExpiresAt: Timestamp.fromMillis(Date.now() - 1_000),
    });
  });
  const replacementTransition = await call<any, RequestWorkshopTransitionOutput>(
    secondOwner.functions,
    'requestWorkshopTransition',
    {
      workshopId: created.workshopId,
      targetPhase: 'Conjugar',
      idempotencyKey: key('transition-replacement'),
    },
  );
  assert.notEqual(replacementTransition.transitionId, expiringTransition.transitionId);
  await environment.withSecurityRulesDisabled(async (context) => {
    const audit = await getDocs(collection(
      context.firestore(),
      'workshops',
      created.workshopId,
      'auditEvents',
    ));
    assert.ok(audit.docs.some((event) => (
      event.data().action === 'workshop.transitionCancelled'
      && event.data().metadata?.transitionId === expiringTransition.transitionId
      && event.data().metadata?.reason === 'deadlineExpired'
    )));
  });
  await call(owner.functions, 'cancelWorkshopTransition', {
    workshopId: created.workshopId,
    transitionId: replacementTransition.transitionId,
    reason: 'Preparar prueba de sesión no canónica',
    idempotencyKey: key('cancel-replacement'),
  });

  await refreshParticipantPresence();
  const invalidDeadlineTransition = await call<any, RequestWorkshopTransitionOutput>(
    owner.functions,
    'requestWorkshopTransition',
    {
      workshopId: created.workshopId,
      targetPhase: 'Conjugar',
      idempotencyKey: key('transition-invalid-deadline'),
    },
  );
  await environment.withSecurityRulesDisabled(async (context) => {
    await updateDoc(doc(context.firestore(), 'workshops', created.workshopId), {
      'transition.deadline': 'invalid',
    });
  });
  const invalidDeadlineReplacement = await call<any, RequestWorkshopTransitionOutput>(
    secondOwner.functions,
    'requestWorkshopTransition',
    {
      workshopId: created.workshopId,
      targetPhase: 'Conjugar',
      idempotencyKey: key('transition-invalid-deadline-replacement'),
    },
  );
  await environment.withSecurityRulesDisabled(async (context) => {
    const audit = await getDocs(collection(
      context.firestore(),
      'workshops',
      created.workshopId,
      'auditEvents',
    ));
    assert.ok(audit.docs.some((event) => (
      event.data().action === 'workshop.transitionCancelled'
      && event.data().metadata?.transitionId === invalidDeadlineTransition.transitionId
      && event.data().metadata?.reason === 'invalidDeadline'
    )));
  });
  await call(owner.functions, 'cancelWorkshopTransition', {
    workshopId: created.workshopId,
    transitionId: invalidDeadlineReplacement.transitionId,
    reason: 'Preparar prueba de sesión no canónica',
    idempotencyKey: key('cancel-invalid-deadline-replacement'),
  });

  await refreshParticipantPresence();
  const futureLease = Timestamp.fromMillis(Date.now() + 5 * 60_000);
  await environment.withSecurityRulesDisabled(async (context) => {
    await setDoc(
      doc(context.firestore(), 'workshops', created.workshopId, 'teams', 'Agua'),
      {
        activeParticipantId: participantCredentials[1].user.uid,
        activeDeviceExpiresAt: futureLease,
      },
      { merge: true },
    );
  });
  const canonicalOnlyTransition = await call<any, RequestWorkshopTransitionOutput>(
    owner.functions,
    'requestWorkshopTransition',
    {
      workshopId: created.workshopId,
      targetPhase: 'Conjugar',
      idempotencyKey: key('transition-canonical-leases'),
    },
  );
  assert.equal(canonicalOnlyTransition.requiredAcks, 3);
  await call(owner.functions, 'cancelWorkshopTransition', {
    workshopId: created.workshopId,
    transitionId: canonicalOnlyTransition.transitionId,
    reason: 'Preparar prueba sin equipos conectados',
    idempotencyKey: key('cancel-canonical-leases'),
  });

  const stalePresenceAt = Date.now() - 90_000;
  await refreshParticipantPresence({ Agua: stalePresenceAt });
  const stalePresenceTransition = await call<any, RequestWorkshopTransitionOutput>(
    owner.functions,
    'requestWorkshopTransition',
    {
      workshopId: created.workshopId,
      targetPhase: 'Conjugar',
      idempotencyKey: key('transition-stale-presence'),
    },
  );
  assert.equal(stalePresenceTransition.requiredAcks, 3);
  await call(owner.functions, 'cancelWorkshopTransition', {
    workshopId: created.workshopId,
    transitionId: stalePresenceTransition.transitionId,
    reason: 'Preparar prueba sin equipos conectados',
    idempotencyKey: key('cancel-stale-presence'),
  });

  const expiredLease = Timestamp.fromMillis(Date.now() - 1_000);
  await environment.withSecurityRulesDisabled(async (context) => {
    const firestore = context.firestore();
    await Promise.all(participantCredentials.flatMap((credential, index) => ([
      updateDoc(
        doc(
          firestore,
          'workshops',
          created.workshopId,
          'participantSessions',
          credential.user.uid,
        ),
        { status: 'active', expiresAt: expiredLease },
      ),
      setDoc(
        doc(firestore, 'workshops', created.workshopId, 'teams', teams[index]),
        { activeDeviceExpiresAt: expiredLease },
        { merge: true },
      ),
    ])));
  });
  const zeroTeamTransition = await call<any, RequestWorkshopTransitionOutput>(
    owner.functions,
    'requestWorkshopTransition',
    {
      workshopId: created.workshopId,
      targetPhase: 'Conjugar',
      idempotencyKey: key('transition-zero-teams'),
    },
  );
  assert.equal(zeroTeamTransition.requiredAcks, 0);
  assert.equal(zeroTeamTransition.state, 'committed');
  await environment.withSecurityRulesDisabled(async (context) => {
    const workshop = await getDoc(
      doc(context.firestore(), 'workshops', created.workshopId),
    );
    assert.equal(workshop.data()?.currentPhase, 'Conjugar');
    assert.equal(workshop.data()?.transition?.state, 'committed');
    assert.equal(workshop.data()?.pendingTransitionId, undefined);
  });
  await refreshParticipantPresence();

  await environment.withSecurityRulesDisabled(async (context) => {
    await updateDoc(doc(context.firestore(), 'workshops', created.workshopId), {
      currentPhase: 'Sublimar',
      unlockedPhases: ['Selección', 'Calcinar', 'Diluir', 'Conjugar', 'Sublimar'],
    });
  });

  const attackIds: string[] = [];
  for (let attackIndex = 0; attackIndex < 10; attackIndex += 1) {
    const attack = await call<any, { attackId: string; attackCount: number }>(
      participantClients[0].functions,
      'submitWorkshopAttack',
      {
        workshopId: created.workshopId,
        toTeam: 'Aire',
        content: 'Ataque controlado ' + attackIndex,
        idempotencyKey: key('attack-' + attackIndex),
      },
    );
    attackIds.push(attack.attackId);
    assert.equal(attack.attackCount, attackIndex + 1);
  }
  await assert.rejects(
    call(participantClients[0].functions, 'submitWorkshopAttack', {
      workshopId: created.workshopId,
      toTeam: 'Aire',
      content: 'Ataque once',
      idempotencyKey: key('attack-eleven'),
    }),
    (error: { code?: string }) => error.code === 'functions/resource-exhausted',
  );

  await call(participantClients[1].functions, 'saveWorkshopDefense', {
    workshopId: created.workshopId,
    attackId: attackIds[0],
    content: 'Defensa inicial',
    idempotencyKey: key('defense-create'),
  });
  await call(participantClients[1].functions, 'saveWorkshopDefense', {
    workshopId: created.workshopId,
    attackId: attackIds[0],
    content: 'Defensa revisada',
    idempotencyKey: key('defense-update'),
  });
  await environment.withSecurityRulesDisabled(async (context) => {
    const defenses = await getDocs(
      collection(context.firestore(), 'workshops', created.workshopId, 'defenses'),
    );
    assert.equal(defenses.size, 1);
    assert.equal(defenses.docs[0].id, attackIds[0]);
    assert.equal(defenses.docs[0].data().content, 'Defensa revisada');
  });

  const completionExpiredLease = Timestamp.fromMillis(Date.now() - 1_000);
  await environment.withSecurityRulesDisabled(async (context) => {
    const firestore = context.firestore();
    await Promise.all(participantCredentials.flatMap((credential, index) => ([
      updateDoc(
        doc(
          firestore,
          'workshops',
          created.workshopId,
          'participantSessions',
          credential.user.uid,
        ),
        { status: 'active', expiresAt: completionExpiredLease },
      ),
      setDoc(
        doc(firestore, 'workshops', created.workshopId, 'teams', teams[index]),
        { activeDeviceExpiresAt: completionExpiredLease },
        { merge: true },
      ),
    ])));
  });
  const zeroTeamCompletion = await call<any, RequestWorkshopTransitionOutput>(
    owner.functions,
    'requestWorkshopTransition',
    {
      workshopId: created.workshopId,
      complete: true,
      idempotencyKey: key('transition-zero-team-completion'),
    },
  );
  assert.equal(zeroTeamCompletion.requiredAcks, 0);
  assert.equal(zeroTeamCompletion.state, 'committed');
  await environment.withSecurityRulesDisabled(async (context) => {
    const firestore = context.firestore();
    const [workshop, activeRoomCode, preservedTeam, audit] = await Promise.all([
      getDoc(doc(firestore, 'workshops', created.workshopId)),
      getDoc(doc(firestore, 'activeRoomCodes', created.roomCode)),
      getDoc(doc(firestore, 'workshops', created.workshopId, 'teams', 'Agua')),
      getDocs(collection(
        firestore,
        'workshops',
        created.workshopId,
        'auditEvents',
      )),
    ]);
    assert.equal(workshop.data()?.status, 'completed');
    assert.ok(workshop.data()?.completedAt instanceof Timestamp);
    assert.equal(workshop.data()?.transition?.state, 'committed');
    assert.equal(workshop.data()?.pendingTransitionId, undefined);
    assert.equal(activeRoomCode.exists(), false);
    assert.deepEqual(preservedTeam.data()?.perspectives, ['late-write-Agua']);
    assert.ok(audit.docs.some((event) => (
      event.data().action === 'workshop.transitionCommitted'
      && event.data().metadata?.transitionId === zeroTeamCompletion.transitionId
      && event.data().metadata?.override === false
    )));
  });

  const longRunningJobId = 'job-long-running';
  const reportId = 'report-long-running';
  const olderThanSeventySeconds = Date.now() - 80_000;
  await environment.withSecurityRulesDisabled(async (context) => {
    const firestore = context.firestore();
    await updateDoc(doc(firestore, 'workshops', created.workshopId), {
      activeReportJobId: longRunningJobId,
      activeReportJobStatus: 'processing',
    });
    await setDoc(
      doc(firestore, 'workshops', created.workshopId, 'reports', reportId),
      {
        workshopId: created.workshopId,
        status: 'draft',
        schemaVersion: 2,
      },
    );
    await setDoc(
      doc(firestore, 'workshops', created.workshopId, 'reportJobs', longRunningJobId),
      {
        workshopId: created.workshopId,
        reportId,
        status: 'processing',
        progress: 40,
        attempts: 1,
        createdAt: Timestamp.fromMillis(olderThanSeventySeconds),
        updatedAt: Timestamp.now(),
        schemaVersion: 2,
      },
    );
  });

  const recoveredJob = await call<Record<string, string>, GetReportJobOutput>(
    owner.functions,
    'getReportJob',
    { workshopId: created.workshopId, jobId: longRunningJobId },
  );
  assert.equal(recoveredJob.status, 'processing');
  assert.equal(recoveredJob.attempts, 1);
  assert.ok((recoveredJob.createdAt ?? Date.now()) <= olderThanSeventySeconds);
  assert.equal(recoveredJob.result, null);

  await assert.rejects(
    call(owner.functions, 'queueReportGeneration', {
      workshopId: created.workshopId,
      reportId,
      idempotencyKey: key('second-report-job'),
    }),
    (error: { code?: string }) => error.code === 'functions/already-exists',
  );
});

test('recycles stale unassigned slots, handles idempotent ACKs, and commits when offline pending teams drop', {
  timeout: resilienceTimeoutMs,
}, async () => {
  environment = await initializeTestEnvironment({ projectId });
  const suffix = Date.now().toString(36);
  const workshopId = 'transition-safety-' + suffix;
  const orgId = 'transition-safety-org-' + suffix;
  const roomCode = ('TSF' + suffix).slice(-10).toUpperCase();
  const owner = createClient('tsf-owner-' + suffix);
  const ownerCredential = await createUserWithEmailAndPassword(
    owner.auth,
    'tsf-' + suffix + '@gfs.es',
    'Fixture-Password-123!',
  );
  const clients = Array.from({ length: 6 }, (_, index) => (
    createClient('tsf-p-' + suffix + '-' + index)
  ));
  const credentials = await Promise.all(clients.map((client) => signInAnonymously(client.auth)));
  const uids = credentials.map((credential) => credential.user.uid);

  await environment.withSecurityRulesDisabled(async (context) => {
    const firestore = context.firestore();
    await setDoc(doc(firestore, 'organizations', orgId), {
      status: 'active',
      schemaVersion: 3,
      commercial: { status: 'active', validFrom: Timestamp.fromMillis(1), validUntil: null },
    });
    await setDoc(doc(firestore, 'organizations', orgId, 'members', ownerCredential.user.uid), {
      role: 'owner',
      status: 'active',
      schemaVersion: 3,
    });
    await setDoc(doc(firestore, 'workshops', workshopId), {
      organizationId: orgId,
      facilitatorUid: ownerCredential.user.uid,
      roomCode,
      status: 'active',
      currentPhase: PHASES[0],
      unlockedPhases: [PHASES[0]],
      schemaVersion: 3,
    });
    await setDoc(doc(firestore, 'activeRoomCodes', roomCode), {
      workshopId,
      organizationId: orgId,
    });
  });

  // 3 assigned teams + 1 unassigned device fill the 4 device slots.
  const assignedTeams = ['Agua', 'Aire', 'Fuego'] as const;
  for (let index = 0; index < assignedTeams.length; index += 1) {
    await call(clients[index].functions, 'joinWorkshopByCode', {
      roomCode,
      idempotencyKey: key('join-assigned-' + index),
    });
    await call(clients[index].functions, 'selectTeam', {
      workshopId,
      team: assignedTeams[index],
      idempotencyKey: key('select-assigned-' + index),
    });
  }
  await call(clients[3].functions, 'joinWorkshopByCode', {
    roomCode,
    idempotencyKey: key('join-unassigned-3'),
  });

  // Active unassigned device (<60s) is protected.
  await assert.rejects(
    call(clients[4].functions, 'joinWorkshopByCode', {
      roomCode,
      idempotencyKey: key('join-blocked-4'),
    }),
    (error: { code?: string }) => error.code === 'functions/resource-exhausted',
  );

  // Stale unassigned device (>60s) is recycled and marked released.
  await environment.withSecurityRulesDisabled(async (context) => {
    await updateDoc(
      doc(context.firestore(), 'workshops', workshopId, 'participantSessions', uids[3]),
      { lastSeenAt: Timestamp.fromMillis(Date.now() - 90_000) },
    );
  });
  const recycledJoin = await call<any, JoinWorkshopOutput>(
    clients[4].functions,
    'joinWorkshopByCode',
    { roomCode, idempotencyKey: key('join-recycled-4') },
  );
  assert.equal(recycledJoin.team, null);
  await environment.withSecurityRulesDisabled(async (context) => {
    const released = await getDoc(
      doc(context.firestore(), 'workshops', workshopId, 'participantSessions', uids[3]),
    );
    assert.equal(released.data()?.status, 'released');
    assert.equal(released.data()?.deviceSlot, undefined);
  });

  // Once all 4 teams are assigned, stale lastSeenAt NEVER causes slot recycling.
  await call(clients[4].functions, 'selectTeam', {
    workshopId,
    team: 'Tierra',
    idempotencyKey: key('select-tierra-4'),
  });
  await environment.withSecurityRulesDisabled(async (context) => {
    await updateDoc(
      doc(context.firestore(), 'workshops', workshopId, 'participantSessions', uids[4]),
      { lastSeenAt: Timestamp.fromMillis(Date.now() - 120_000) },
    );
  });
  await assert.rejects(
    call(clients[5].functions, 'joinWorkshopByCode', {
      roomCode,
      idempotencyKey: key('join-blocked-all-teams-5'),
    }),
    (error: { code?: string }) => error.code === 'functions/resource-exhausted',
  );

  // Idempotent ACK while requested and after committed.
  await environment.withSecurityRulesDisabled(async (context) => {
    const freshNow = Timestamp.fromMillis(Date.now());
    await updateDoc(
      doc(context.firestore(), 'workshops', workshopId, 'participantSessions', uids[4]),
      { lastSeenAt: freshNow },
    );
  });
  const firstTransition = await call<any, RequestWorkshopTransitionOutput>(
    owner.functions,
    'requestWorkshopTransition',
    {
      workshopId,
      targetPhase: PHASES[1],
      idempotencyKey: key('req-phase-1'),
    },
  );
  assert.equal(firstTransition.requiredAcks, 4);
  const ackFirst = await call<any, AckWorkshopTransitionOutput>(
    clients[0].functions,
    'acknowledgeWorkshopTransition',
    {
      workshopId,
      transitionId: firstTransition.transitionId,
      idempotencyKey: key('ack-agua-1'),
    },
  );
  assert.equal(ackFirst.state, 'requested');
  assert.equal(ackFirst.receivedAcks, 1);

  const duplicateRequestedAck = await call<any, AckWorkshopTransitionOutput>(
    clients[0].functions,
    'acknowledgeWorkshopTransition',
    {
      workshopId,
      transitionId: firstTransition.transitionId,
      idempotencyKey: key('ack-agua-duplicate-requested'),
    },
  );
  assert.equal(duplicateRequestedAck.state, 'requested');
  assert.equal(duplicateRequestedAck.receivedAcks, 1);

  for (const clientIndex of [1, 2, 4]) {
    await call<any, AckWorkshopTransitionOutput>(
      clients[clientIndex].functions,
      'acknowledgeWorkshopTransition',
      {
        workshopId,
        transitionId: firstTransition.transitionId,
        idempotencyKey: key('ack-peer-' + clientIndex),
      },
    );
  }
  const lateCommittedAck = await call<any, AckWorkshopTransitionOutput>(
    clients[0].functions,
    'acknowledgeWorkshopTransition',
    {
      workshopId,
      transitionId: firstTransition.transitionId,
      idempotencyKey: key('ack-agua-after-committed'),
    },
  );
  assert.equal(lateCommittedAck.state, 'committed');
  assert.equal(lateCommittedAck.requiredAcks, 4);
  assert.equal(lateCommittedAck.receivedAcks, 4);

  // Stale-drop commit after 15s grace when missing team goes offline >60s.
  const secondTransition = await call<any, RequestWorkshopTransitionOutput>(
    owner.functions,
    'requestWorkshopTransition',
    {
      workshopId,
      targetPhase: PHASES[2],
      idempotencyKey: key('req-phase-2'),
    },
  );
  for (const clientIndex of [0, 1, 2]) {
    await call(clients[clientIndex].functions, 'acknowledgeWorkshopTransition', {
      workshopId,
      transitionId: secondTransition.transitionId,
      idempotencyKey: key('ack-p2-' + clientIndex),
    });
  }
  await environment.withSecurityRulesDisabled(async (context) => {
    await updateDoc(
      doc(context.firestore(), 'workshops', workshopId, 'participantSessions', uids[4]),
      { lastSeenAt: Timestamp.fromMillis(Date.now() - 90_000) },
    );
  });
  // Before 15s grace, commit without override still rejects.
  await assert.rejects(
    call(owner.functions, 'commitWorkshopTransition', {
      workshopId,
      transitionId: secondTransition.transitionId,
      idempotencyKey: key('commit-before-grace'),
    }),
    (error: { code?: string }) => error.code === 'functions/failed-precondition',
  );
  // After 15s grace, commit without override succeeds and records staleDroppedTeams.
  await environment.withSecurityRulesDisabled(async (context) => {
    await updateDoc(doc(context.firestore(), 'workshops', workshopId), {
      'transition.requestedAt': Timestamp.fromMillis(Date.now() - 20_000),
    });
  });
  const staleDropCommit = await call<any, { state: string }>(
    owner.functions,
    'commitWorkshopTransition',
    {
      workshopId,
      transitionId: secondTransition.transitionId,
      idempotencyKey: key('commit-after-grace'),
    },
  );
  assert.equal(staleDropCommit.state, 'committed');
  await environment.withSecurityRulesDisabled(async (context) => {
    const firestore = context.firestore();
    const workshop = await getDoc(doc(firestore, 'workshops', workshopId));
    assert.equal(workshop.data()?.currentPhase, PHASES[2]);
    assert.deepEqual(workshop.data()?.transition?.staleDroppedTeams, ['Tierra']);
    assert.equal(workshop.data()?.transition?.override, null);
    const audit = await getDocs(collection(firestore, 'workshops', workshopId, 'auditEvents'));
    assert.ok(audit.docs.some((event) => (
      event.data().action === 'workshop.transitionCommitted'
      && event.data().metadata?.transitionId === secondTransition.transitionId
      && event.data().metadata?.override === false
      && event.data().metadata?.staleDroppedTeams === 'Tierra'
      && event.data().metadata?.previousPhase === PHASES[1]
      && event.data().metadata?.requestedByUid === ownerCredential.user.uid
    )));
  });
});
