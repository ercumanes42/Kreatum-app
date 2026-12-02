import { createHash } from 'node:crypto';
import { getFirestore, Timestamp } from 'firebase-admin/firestore';
import { logger } from 'firebase-functions';
import { onDocumentCreated } from 'firebase-functions/v2/firestore';
import { RUNTIME_SERVICE_ACCOUNT } from '../runtimeOptions.js';

const REGION = process.env.KREATUM_FUNCTIONS_REGION?.trim() || 'europe-west1';
export const INDEXED_ACTIONS = new Set([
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
]);

const CONTROL_CHARACTERS_PATTERN = /[\u0000-\u001F\u007F]/g;

const cleanText = (value: unknown, maxLength = 500) => typeof value === 'string'
  ? value.replace(CONTROL_CHARACTERS_PATTERN, ' ').replace(/\s+/g, ' ').trim().slice(0, maxLength)
  : '';

const isSafeDocumentSegment = (value: string) => value.length > 0
  && value.length <= 128
  && !value.includes('/')
  && value !== '.'
  && value !== '..';

const hashIdentifier = (value: string) =>
  createHash('sha256').update(value).digest('hex').slice(0, 16);

export const isSystemActor = (actorId: string) =>
  actorId === 'system' || actorId.startsWith('system:');

const formatTeamList = (value: unknown): string => {
  if (Array.isArray(value)) {
    return value
      .map((item) => cleanText(item, 40))
      .filter(Boolean)
      .join(', ');
  }
  if (typeof value === 'string') {
    return value
      .split(',')
      .map((item) => cleanText(item, 40))
      .filter(Boolean)
      .join(', ');
  }
  return '';
};

export const resolveMemberLookupUid = (
  actorId: string,
  metadata: Record<string, unknown>,
): string | null => {
  if (isSystemActor(actorId)) {
    const requestedByUid = cleanText(metadata.requestedByUid, 128);
    return isSafeDocumentSegment(requestedByUid) ? requestedByUid : null;
  }
  return isSafeDocumentSegment(actorId) ? actorId : null;
};

export const resolveActorAttribution = (
  actorId: string,
  member: Record<string, unknown> | undefined,
): { actorEmail: string; actorName: string } => {
  const actorEmail = cleanText(member?.email, 254);
  const actorName = `${cleanText(member?.firstName, 80)} ${cleanText(member?.lastName, 80)}`.trim();
  if (isSystemActor(actorId) && !actorEmail && !actorName) {
    return { actorEmail: '', actorName: 'Sistema' };
  }
  return { actorEmail, actorName };
};

export type AuditStateRecord = Record<string, string | number | boolean | null>;

export const stateForAction = (
  action: string,
  metadata: Record<string, unknown>,
): { previousState: AuditStateRecord | null; newState: AuditStateRecord | null } => {
  if (action === 'workshop.created') return { previousState: null, newState: { status: 'active' } };
  if (action === 'workshop.resumed') return { previousState: { status: 'active' }, newState: { status: 'active' } };
  if (action === 'workshop.phaseChanged') return {
    previousState: { phase: cleanText(metadata.from, 80) },
    newState: { phase: cleanText(metadata.to, 80) },
  };
  if (action === 'workshop.selectionReset') return {
    previousState: { status: 'active' },
    newState: { status: 'active' },
  };
  if (action === 'workshop.completed') return {
    previousState: { status: 'active' },
    newState: { status: 'completed' },
  };
  if (action === 'workshop.archived') return {
    previousState: { status: cleanText(metadata.previousStatus, 40) || null },
    newState: { status: 'archived' },
  };
  if (action === 'workshop.deleted') return {
    previousState: { status: cleanText(metadata.previousStatus, 40) || null },
    newState: { status: 'pendingDeletion' },
  };
  if (action === 'workshop.restored') return {
    previousState: { status: 'pendingDeletion' },
    newState: { status: cleanText(metadata.restoredStatus, 40) || 'archived' },
  };
  if (action === 'workshop.transitionCommitted') {
    const kind = cleanText(metadata.kind, 40);
    if (kind === 'complete') {
      return {
        previousState: { status: 'active' },
        newState: { status: 'completed' },
      };
    }
    if (kind === 'phase') {
      const previousPhase = cleanText(metadata.previousPhase, 80);
      return {
        previousState: previousPhase ? { phase: previousPhase } : null,
        newState: { phase: cleanText(metadata.targetPhase, 80) },
      };
    }
    return { previousState: null, newState: null };
  }
  if (action === 'workshop.transitionCancelled') return {
    previousState: { status: 'active' },
    newState: { status: 'active' },
  };
  if (action === 'workshop.controlUpdated') return {
    previousState: null,
    newState: { sublimarDefenseUnlocked: Boolean(metadata.sublimarDefenseUnlocked) },
  };
  if (action === 'report.generated') return {
    previousState: null,
    newState: { reportStatus: 'draft' },
  };
  if (action === 'report.artifacts_generated') return {
    previousState: null,
    newState: { reportStatus: 'draft' },
  };
  if (action === 'report.editorial_updated') return {
    previousState: { reportStatus: 'draft' },
    newState: { reportStatus: 'draft' },
  };
  if (action === 'report.published') return {
    previousState: { reportStatus: 'draft' },
    newState: { reportStatus: 'published' },
  };
  return { previousState: null, newState: null };
};

export const reasonForAction = (
  action: string,
  metadata: Record<string, unknown>,
): string | null => {
  if (action === 'workshop.transitionCommitted') {
    const parts: string[] = [];
    const overrideReason = cleanText(metadata.overrideReason);
    const explicitReason = cleanText(metadata.reason);
    const staleTeams = formatTeamList(metadata.staleDroppedTeams);
    const pendingTeams = formatTeamList(metadata.pendingTeams);

    if (overrideReason) {
      parts.push(overrideReason);
    } else if (explicitReason) {
      parts.push(explicitReason);
    } else if (metadata.override === true) {
      parts.push(pendingTeams
        ? `Transición forzada (equipos pendientes: ${pendingTeams})`
        : 'Transición forzada');
    }

    if (staleTeams) {
      parts.push(`Equipos desconectados omitidos: ${staleTeams}`);
    }

    return cleanText(parts.join(' · ')) || null;
  }
  return cleanText(metadata.reason) || null;
};

export const buildIndexedWorkshopAuditEvent = ({
  workshopId,
  eventId,
  action,
  actorId,
  metadata,
  member,
  createdAt,
}: {
  workshopId: string;
  eventId: string;
  action: string;
  actorId: string;
  metadata: Record<string, unknown>;
  member?: Record<string, unknown>;
  createdAt: Timestamp;
}) => {
  const targetType = action.startsWith('report.') ? 'report' : 'workshop';
  const targetId = targetType === 'report' && typeof metadata.reportId === 'string'
    ? metadata.reportId
    : workshopId;
  const { previousState, newState } = stateForAction(action, metadata);
  const { actorEmail, actorName } = resolveActorAttribution(actorId, member);
  return {
    action,
    actorId,
    actorEmail,
    actorName,
    targetType,
    targetId,
    previousState,
    newState,
    reason: reasonForAction(action, metadata),
    createdAt,
    source: { workshopId, eventId },
    schemaVersion: 3,
  };
};

export const indexWorkshopAuditEvent = onDocumentCreated({
  region: REGION,
  serviceAccount: RUNTIME_SERVICE_ACCOUNT,
  document: 'workshops/{workshopId}/auditEvents/{eventId}',
  maxInstances: 20,
  memory: '256MiB',
}, async (event) => {
  const audit = event.data?.data() ?? {};
  const action = cleanText(audit.action, 120);
  if (!INDEXED_ACTIONS.has(action)) return;
  const workshopId = event.params.workshopId;
  const actorId = cleanText(audit.actorId, 128);
  if (!actorId) {
    logger.error('Workshop audit event lacks actor id.', {
      workshopIdHash: hashIdentifier(workshopId),
      eventIdHash: hashIdentifier(event.params.eventId),
    });
    return;
  }
  const db = getFirestore();
  const workshopSnapshot = await db.doc(`workshops/${workshopId}`).get();
  const organizationId = cleanText(workshopSnapshot.data()?.organizationId, 128);
  if (!organizationId) {
    logger.error('Workshop audit event lacks organization.', {
      workshopIdHash: hashIdentifier(workshopId),
      eventIdHash: hashIdentifier(event.params.eventId),
    });
    return;
  }
  const metadata = audit.metadata && typeof audit.metadata === 'object' && !Array.isArray(audit.metadata)
    ? audit.metadata as Record<string, unknown>
    : {};
  const memberLookupUid = resolveMemberLookupUid(actorId, metadata);
  const memberSnapshot = memberLookupUid
    ? await db.doc(`organizations/${organizationId}/members/${memberLookupUid}`).get()
    : null;
  const indexedEvent = buildIndexedWorkshopAuditEvent({
    workshopId,
    eventId: event.params.eventId,
    action,
    actorId,
    metadata,
    member: memberSnapshot?.data(),
    createdAt: audit.createdAt instanceof Timestamp ? audit.createdAt : Timestamp.now(),
  });
  const indexedRef = db.doc(
    `organizations/${organizationId}/auditEvents/workshop_${workshopId}_${event.params.eventId}`,
  );
  try {
    await indexedRef.create(indexedEvent);
  } catch (error) {
    if ((error as { code?: number }).code !== 6) throw error;
  }
});
