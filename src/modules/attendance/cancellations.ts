import { and, asc, eq, gte, inArray, lte } from 'drizzle-orm';
import { Router } from 'express';
import { z } from 'zod';
import { db } from '../../db/client.js';
import {
  batches,
  coachSessions,
  makeupExcusals,
  sessionCancellations,
  studentAttendance,
  users,
} from '../../db/schema/index.js';
import {
  addDays,
  diffDays,
  formatDisplayDate,
  onDay,
  todayInAppTz,
  type IsoDate,
} from '../../lib/dates.js';
import type { AuthUser } from '../auth/auth.types.js';
import { AppError } from '../../lib/errors.js';
import { created, noContent, ok } from '../../lib/http.js';
import { parse, zId, zIdParam, zIsoDate } from '../../lib/validation.js';
import { currentUser } from '../../middleware/auth.js';
import { assertBatchAccess } from '../access/access.js';
import { audit, auditCtx } from '../audit/audit.service.js';
import { noticeSessionCancelled } from '../push/coach-notices.js';
import { notifyAdmins, notifyInBackground } from '../push/push.service.js';
import { isAdmin } from '../access/access.js';
import {
  noticeMakeupsReleased,
  releaseBookings,
  releaseForGood,
  resolutionsFor,
} from '../schedule/makeups.js';
import { noticeMakeupsLost } from '../schedule/missed-makeups.routes.js';
import { lockSchedule } from '../schedule/session-changes.js';
import { requireSession, rosterDay, sessionOn } from '../schedule/schedule.js';

/** Cancellation for one session, or null. */
export async function getCancellation(batchId: string, date: IsoDate) {
  const row = await db.query.sessionCancellations.findFirst({
    where: and(eq(sessionCancellations.batchId, batchId), eq(sessionCancellations.date, date)),
  });
  return row ? { reason: row.reason, cancelledAt: row.createdAt } : null;
}

/** Map of `${batchId}:${date}` → reason for the given batches and range. */
export async function cancellationsIn(
  batchIds: string[],
  from: IsoDate,
  to: IsoDate,
): Promise<Map<string, string>> {
  if (!batchIds.length) return new Map();
  const rows = await db
    .select({
      batchId: sessionCancellations.batchId,
      date: sessionCancellations.date,
      reason: sessionCancellations.reason,
    })
    .from(sessionCancellations)
    .where(
      and(
        inArray(sessionCancellations.batchId, batchIds),
        gte(sessionCancellations.date, from),
        lte(sessionCancellations.date, to),
      ),
    );
  return new Map(rows.map((r) => [`${r.batchId}:${r.date}`, r.reason]));
}

export async function assertNotCancelled(batchId: string, date: IsoDate) {
  const c = await getCancellation(batchId, date);
  if (c) throw AppError.unprocessable(`This session was cancelled (${c.reason})`);
}

/** Mounted at /batches. Admins and the batch's coach can cancel or restore sessions. */
export const cancellationsRouter = Router();

/** How far ahead a session can be cancelled (e.g. announced holidays). */
const MAX_DAYS_AHEAD = 90;
/** Coaches can cancel up to a week back (e.g. forgot to record a rain-out); admins anytime. */
const COACH_DAYS_BACK = 7;

cancellationsRouter.get('/:id/cancellations', async (req, res) => {
  const { id } = parse(zIdParam, req.params);
  const q = parse(z.object({ from: zIsoDate.optional(), to: zIsoDate.optional() }), req.query);
  await assertBatchAccess(currentUser(req), id);
  const from = q.from ?? addDays(todayInAppTz(), -30);
  const to = q.to ?? addDays(todayInAppTz(), MAX_DAYS_AHEAD);
  const rows = await db
    .select({
      id: sessionCancellations.id,
      date: sessionCancellations.date,
      reason: sessionCancellations.reason,
      createdAt: sessionCancellations.createdAt,
      cancelledBy: { id: users.id, name: users.name },
    })
    .from(sessionCancellations)
    .leftJoin(users, eq(users.id, sessionCancellations.cancelledById))
    .where(
      and(
        eq(sessionCancellations.batchId, id),
        gte(sessionCancellations.date, from),
        lte(sessionCancellations.date, to),
      ),
    )
    .orderBy(asc(sessionCancellations.date));
  ok(res, rows);
});

const CancelBody = z.object({
  date: zIsoDate,
  reason: z.string().trim().min(3, 'Please give a reason').max(300),
  /**
   * Cancelled for good (straight to Cancelled), the default for the batch's own coach and admins.
   * False: it waits in Missed sessions → To make up, the only choice a substitute has.
   */
  forGood: z.boolean().optional(),
  /** Go ahead despite the warnings (a rescheduled session, make-ups booked). */
  confirm: z.boolean().optional(),
});

/** Only the batch's own coach or an admin decides a session won't be made up (not a substitute). */
export function assertMayCancelForGood(user: AuthUser, batch: { coachId: string }) {
  if (!isAdmin(user) && batch.coachId !== user.id)
    throw AppError.forbidden(
      'Only the batch’s own coach or an admin can cancel a session for good. Cancel it to be made up later instead.',
    );
}

cancellationsRouter.post('/:id/cancellations', async (req, res) => {
  const { id } = parse(zIdParam, req.params);
  const body = parse(CancelBody, req.body);
  const user = currentUser(req);
  const batch = await assertBatchAccess(user, id, { on: body.date });
  const today = todayInAppTz();

  await requireSession(batch, body.date);
  if (body.forGood) assertMayCancelForGood(user, batch);
  const forGood = body.forGood ?? (isAdmin(user) || batch.coachId === user.id);
  if (diffDays(today, body.date) > MAX_DAYS_AHEAD) {
    throw AppError.unprocessable(`Sessions can be cancelled up to ${MAX_DAYS_AHEAD} days ahead`);
  }
  if (user.role === 'coach' && diffDays(body.date, today) > COACH_DAYS_BACK) {
    throw AppError.unprocessable(
      `Coaches can cancel sessions up to ${COACH_DAYS_BACK} days back. Ask an admin for older dates.`,
    );
  }

  const { row, released } = await db.transaction(async (tx) => {
    if (forGood) await lockSchedule(tx);
    // Serialised with check-ins, attendance and moves of this batch, so both can't be recorded.
    const [locked] = await tx.select().from(batches).where(eq(batches.id, id)).for('update');
    // It may have been moved away meanwhile.
    const s = await requireSession(locked!, body.date, tx);
    const [marks, checkIns] = await Promise.all([
      tx.$count(
        studentAttendance,
        and(eq(studentAttendance.batchId, id), eq(studentAttendance.date, body.date)),
      ),
      tx.$count(
        coachSessions,
        and(eq(coachSessions.batchId, id), eq(coachSessions.date, body.date)),
      ),
    ]);
    if (marks > 0 || checkIns > 0) {
      throw AppError.unprocessable(
        'Attendance or a coach check-in is already recorded for this session, so it happened. Correct those records instead of cancelling.',
        { attendance: marks, checkIns },
      );
    }

    let gone: Awaited<ReturnType<typeof releaseForGood>> = [];
    if (forGood) {
      if (s.kind === 'moved' && !body.confirm)
        throw AppError.conflict(
          `This session was rescheduled here from ${formatDisplayDate(s.originalDate!)}. Cancelling it for good means its students won’t have it at all.`,
          { warnings: [{ code: 'rescheduled' }] },
        );
      gone = await releaseForGood(tx, id, rosterDay(s), body.confirm);
    }
    const [added] = await tx
      .insert(sessionCancellations)
      .values({
        batchId: id,
        date: body.date,
        reason: body.reason,
        cancelledById: user.id,
        ...(forGood
          ? { closedAt: new Date(), closedById: user.id, closedReason: body.reason }
          : {}),
      })
      .returning();
    await audit(
      {
        ...auditCtx(req),
        action: forGood ? 'session.cancelled_for_good' : 'session.cancelled',
        entityType: 'batch',
        entityId: id,
        metadata: { date: body.date, reason: body.reason, released: gone.length || undefined },
      },
      tx,
    );
    return { row: added, released: gone };
  });

  notifyInBackground(() => noticeSessionCancelled(id, body.date, user.id, body.reason));
  notifyInBackground(() => noticeMakeupsLost(id, body.date, user.id));
  notifyInBackground(() => noticeMakeupsReleased(released, batch.name, user.id));
  if (user.role === 'coach')
    notifyInBackground(() =>
      notifyAdmins({
        category: 'sessions',
        icon: '🚫',
        title: `${batch.name} is cancelled ${onDay(body.date)}`,
        body: `${user.name}: ${body.reason}. ${forGood ? 'Cancelled for good: it won’t be made up.' : 'It can be rescheduled.'}`,
        link: '/missed-sessions',
        tag: `session-${id}-${body.date}`,
      }),
    );
  created(res, row);
});

cancellationsRouter.delete('/:id/cancellations/:date', async (req, res) => {
  const { id, date } = parse(z.object({ id: zId, date: zIsoDate }), req.params);
  const user = currentUser(req);
  await assertBatchAccess(user, id, { on: date });
  const row = await db.transaction(async (tx) => {
    await lockSchedule(tx);
    const [batch] = await tx.select().from(batches).where(eq(batches.id, id)).for('update');
    const [was] = await tx
      .select({ closedAt: sessionCancellations.closedAt })
      .from(sessionCancellations)
      .where(and(eq(sessionCancellations.batchId, id), eq(sessionCancellations.date, date)));
    if (was?.closedAt) assertMayCancelForGood(user, batch!);
    // Rescheduled: undo that first, or the batch would run twice for one session.
    if (!(await sessionOn(batch!, date, tx)))
      throw AppError.conflict('This session was rescheduled. Undo the reschedule first.');
    // Students who already made it up elsewhere can't have it twice; bookings to come are dropped.
    const day = rosterDay((await sessionOn(batch!, date, tx))!);
    const stands = [...(await resolutionsFor([id], { day, tx })).values()];
    const done = stands.filter((r) => r.state === 'made-up').length;
    if (done)
      throw AppError.conflict(
        `${done} student${done === 1 ? ' has' : 's have'} already made this session up in another batch. Reschedule it for the rest instead.`,
      );
    await releaseBookings(tx, id, day, ['booked', 'lapsed']);
    await tx
      .delete(makeupExcusals)
      .where(and(eq(makeupExcusals.batchId, id), eq(makeupExcusals.date, day)));
    const [gone] = await tx
      .delete(sessionCancellations)
      .where(and(eq(sessionCancellations.batchId, id), eq(sessionCancellations.date, date)))
      .returning();
    return gone;
  });
  if (!row) throw AppError.notFound('Cancellation');
  await audit({
    ...auditCtx(req),
    action: 'session.restored',
    entityType: 'batch',
    entityId: id,
    metadata: { date, reason: row.reason },
  });
  notifyInBackground(() => noticeSessionCancelled(id, date, user.id, row.reason, true));
  noContent(res);
});
