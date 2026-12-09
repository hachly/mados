// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { newId, replaceEmails } from '@mados/shared';
import type { DispatchSettlement } from './dispatch.ts';

export type OperationsKind = 'unknown-outcome' | 'failed-send' | 'paused-sender' | 'job' | 'duty' | 'failed-event';

export interface OperationsItem {
  id: string;
  kind: OperationsKind;
  subAccountId: string | null;
  channel: string;
  messageId: string | null;
  stepId: string | null;
  providerRef: string | null;
  providerStatus: string | null;
  amount: { amountMicros: number; currency: string } | null;
  since: string;
  duty?: { tool: string; objectId: string; title: string } | null;
}

interface Queryable {
  query<R extends object = Record<string, unknown>>(text: string, values?: unknown[]): Promise<{ rows: R[] }>;
}

export interface SettledSend {
  sub_account_id: string;
  account_id: string;
  id: string;
  module: string;
  channel: string;
  purpose: string;
  send_state: number;
  send_started_at: Date | null;
  source?: { enrollmentId?: string; stepId?: string } | null;
}

function withoutContact(text: string): string {
  return replaceEmails(text, '[address]').replace(/\+?\d[\d\s().-]{6,}\d/g, '[number]');
}

export async function recordSendIssue(system: Queryable, row: SettledSend, settlement: DispatchSettlement): Promise<void> {
  const found = settlement.outcome === 'sent' && row.send_state === 1;
  if (!found && settlement.outcome !== 'unknown' && settlement.outcome !== 'refused' && settlement.outcome !== 'failed') return;
  const kind = settlement.outcome === 'refused' || settlement.outcome === 'failed' ? 'failed-send' : 'unknown-outcome';
  const status = found
    ? "The provider's lookup found it sent after the dispatcher stopped mid-send; it was not sent again."
    : withoutContact([settlement.code, settlement.reason ?? settlement.outcome].filter((part) => part !== undefined && part !== '').join(': '));
  await system.query(
    `INSERT INTO engine.send_issue AS s (sub_account_id, account_id, kind, message_id, module, channel, purpose, enrollment_id, step_id, provider_ref, provider_status, since, resolved_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $12, $13, $8, $9, coalesce($10, now()), CASE WHEN $11 THEN now() END)
     ON CONFLICT (sub_account_id, account_id, kind, message_id) DO UPDATE
       SET provider_ref = coalesce(excluded.provider_ref, s.provider_ref), provider_status = excluded.provider_status, resolved_at = excluded.resolved_at,
           enrollment_id = coalesce(s.enrollment_id, excluded.enrollment_id), step_id = coalesce(s.step_id, excluded.step_id)`,
    [
      row.sub_account_id,
      row.account_id,
      kind,
      row.id,
      row.module,
      row.channel,
      row.purpose,
      settlement.providerId ?? null,
      status,
      row.send_started_at,
      found,
      row.source?.enrollmentId ?? null,
      row.source?.stepId ?? null,
    ],
  );
}

export async function noteSendStep(db: Queryable, note: { messageId: string; enrollmentId: string; stepId: string }): Promise<void> {
  await db.query('SELECT engine.dispatch_step_note($1, $2, $3)', [note.messageId, note.enrollmentId, note.stepId]);
}

export async function reportSenderPaused(db: Queryable, sender: { channel: string; senderId: string; status: string }): Promise<void> {
  await db.query('SELECT engine.sender_paused($1, $2, $3)', [sender.channel, sender.senderId, withoutContact(sender.status)]);
}

export async function reportSenderResumed(db: Queryable, sender: { channel: string; senderId: string }): Promise<void> {
  await db.query('SELECT engine.sender_resumed($1, $2)', [sender.channel, sender.senderId]);
}

export async function openDuty(db: Queryable, duty: { tool: string; objectId: string; input: Record<string, unknown>; title: string; opensAt: Date }): Promise<void> {
  await db.query(
    `INSERT INTO operator_duties (sub_account_id, account_id, id, tool, object_id, input, title, opens_at)
     VALUES (tenancy.sub_account_id(), tenancy.account_id(), $1, $2, $3, $4::jsonb, $5, $6)
     ON CONFLICT (sub_account_id, account_id, tool, object_id) WHERE done_at IS NULL AND closed_at IS NULL DO NOTHING`,
    [newId(), duty.tool, duty.objectId, JSON.stringify(duty.input), duty.title, duty.opensAt],
  );
}

export async function closeDuty(db: Queryable, duty: { tool: string; objectId: string }): Promise<void> {
  await db.query(
    `UPDATE operator_duties SET closed_at = now()
      WHERE sub_account_id = tenancy.sub_account_id() AND account_id = tenancy.account_id() AND tool = $1 AND object_id = $2 AND done_at IS NULL AND closed_at IS NULL`,
    [duty.tool, duty.objectId],
  );
}

const STUCK = '15 minutes';

export async function operationsQueue(migrator: Queryable, filter: { accountId: string; kind?: OperationsKind; subAccountId?: string; now?: Date }): Promise<OperationsItem[]> {
  const want = (kind: OperationsKind) => filter.kind === undefined || filter.kind === kind;
  const items: OperationsItem[] = [];
  if (want('duty')) {
    const { rows } = await migrator.query<{ id: string; sub_account_id: string; tool: string; object_id: string; title: string; opens_at: Date }>(
      `SELECT id, sub_account_id, tool, object_id, title, opens_at FROM operator_duties
        WHERE account_id = $1 AND done_at IS NULL AND closed_at IS NULL AND opens_at <= coalesce($2, now()) AND ($3::uuid IS NULL OR sub_account_id = $3)
        ORDER BY opens_at DESC LIMIT 1000`,
      [filter.accountId, filter.now ?? null, filter.subAccountId ?? null],
    );
    for (const r of rows) {
      items.push({
        id: r.id,
        kind: 'duty',
        subAccountId: r.sub_account_id,
        channel: '',
        messageId: null,
        stepId: null,
        providerRef: null,
        providerStatus: null,
        amount: null,
        since: r.opens_at.toISOString(),
        duty: { tool: r.tool, objectId: r.object_id, title: r.title },
      });
    }
  }
  if (want('unknown-outcome') || want('failed-send')) {
    const { rows } = await migrator.query<{
      kind: 'unknown-outcome' | 'failed-send';
      sub_account_id: string;
      message_id: string;
      channel: string;
      step_id: string | null;
      provider_ref: string | null;
      provider_status: string | null;
      since: Date;
    }>(
      `SELECT kind, sub_account_id, message_id, channel, step_id, provider_ref, provider_status, since FROM engine.send_issue
        WHERE account_id = $1 AND ($2::text IS NULL OR kind = $2) AND ($3::uuid IS NULL OR sub_account_id = $3)
        ORDER BY since DESC LIMIT 1000`,
      [filter.accountId, filter.kind === 'unknown-outcome' || filter.kind === 'failed-send' ? filter.kind : null, filter.subAccountId ?? null],
    );
    for (const r of rows) {
      items.push({
        id: r.message_id,
        kind: r.kind,
        subAccountId: r.sub_account_id,
        channel: r.channel,
        messageId: r.message_id,
        stepId: r.step_id,
        providerRef: r.provider_ref,
        providerStatus: r.provider_status,
        amount: null,
        since: r.since.toISOString(),
      });
    }
  }
  if (want('unknown-outcome')) {
    const { rows } = await migrator.query<{ sub_account_id: string; enrollment_id: string; step: number; ref: string; purpose: string; resolution: string | null; send_started_at: Date; step_id: string | null }>(
      `SELECT u.sub_account_id, u.enrollment_id, u.step, u.ref, u.purpose, u.resolution, u.send_started_at,
              (SELECT v.definition -> 'steps' -> u.step ->> 'id' FROM engine.history h JOIN engine.workflow_version v
                  ON v.sub_account_id = h.sub_account_id AND v.account_id = h.account_id AND v.id = h.workflow_version_id
                WHERE h.sub_account_id = u.sub_account_id AND h.account_id = u.account_id AND h.enrollment_id = u.enrollment_id LIMIT 1) AS step_id
         FROM engine.unknown_outcome u
        WHERE u.account_id = $1 AND ($2::uuid IS NULL OR u.sub_account_id = $2)
        ORDER BY u.send_started_at DESC LIMIT 1000`,
      [filter.accountId, filter.subAccountId ?? null],
    );
    for (const r of rows) {
      items.push({
        id: r.enrollment_id,
        kind: 'unknown-outcome',
        subAccountId: r.sub_account_id,
        channel: r.purpose,
        messageId: null,
        stepId: r.step_id,
        providerRef: r.ref,
        providerStatus: r.resolution ?? 'The provider has not said whether it went; it is not sent again.',
        amount: null,
        since: r.send_started_at.toISOString(),
      });
    }
  }
  if (want('paused-sender')) {
    const { rows } = await migrator.query<{ sub_account_id: string; channel: string; sender_id: string; status: string; since: Date }>(
      `SELECT sub_account_id, channel, sender_id, status, since FROM engine.paused_sender
        WHERE account_id = $1 AND resumed_at IS NULL AND ($2::uuid IS NULL OR sub_account_id = $2)
        ORDER BY since DESC LIMIT 1000`,
      [filter.accountId, filter.subAccountId ?? null],
    );
    for (const r of rows) {
      items.push({
        id: r.sender_id,
        kind: 'paused-sender',
        subAccountId: r.sub_account_id,
        channel: r.channel,
        messageId: null,
        stepId: null,
        providerRef: r.sender_id,
        providerStatus: r.status,
        amount: null,
        since: r.since.toISOString(),
      });
    }
  }
  if (want('job') && filter.subAccountId === undefined) {
    const { rows } = await migrator.query<{ id: string; kind: string; status: string; failed: number; skipped: number; waiting: number; stuck: boolean; since: Date }>(
      `SELECT j.id, j.kind, j.status, j.created_at AS since,
              count(*) FILTER (WHERE i.status = 'failed')::int AS failed, count(*) FILTER (WHERE i.status = 'skipped')::int AS skipped,
              count(*) FILTER (WHERE i.status = 'pending')::int AS waiting,
              (j.status = 'running' AND j.updated_at < now() - interval '${STUCK}') AS stuck
         FROM engine.jobs j JOIN engine.job_items i ON i.account_id = j.account_id AND i.job_id = j.id
        WHERE j.account_id = $1
        GROUP BY j.account_id, j.id
       HAVING j.status = 'stopped' OR count(*) FILTER (WHERE i.status = 'failed') > 0 OR (j.status = 'running' AND j.updated_at < now() - interval '${STUCK}')
        ORDER BY j.created_at DESC LIMIT 1000`,
      [filter.accountId],
    );
    for (const r of rows) {
      const state = r.stuck ? `running, no step for ${STUCK}` : r.status;
      items.push({
        id: r.id,
        kind: 'job',
        subAccountId: null,
        channel: r.kind,
        messageId: null,
        stepId: null,
        providerRef: null,
        providerStatus: `${state}: ${r.failed} failed, ${r.skipped} skipped, ${r.waiting} waiting`,
        amount: null,
        since: r.since.toISOString(),
      });
    }
  }
  if (want('failed-event')) {
    const { rows } = await migrator.query<{ sub_account_id: string; event_id: string; type: string; tool: string; tries: number; error: { code?: unknown; message?: unknown }; given_up_at: Date }>(
      `SELECT sub_account_id, event_id, type, tool, tries, error, given_up_at FROM engine.failed_event
        WHERE account_id = $1 AND ($2::uuid IS NULL OR sub_account_id = $2)
        ORDER BY given_up_at DESC LIMIT 1000`,
      [filter.accountId, filter.subAccountId ?? null],
    );
    for (const r of rows) {
      items.push({
        id: r.event_id,
        kind: 'failed-event',
        subAccountId: r.sub_account_id,
        channel: r.type,
        messageId: null,
        stepId: null,
        providerRef: r.tool,
        providerStatus: withoutContact(`Given up after ${r.tries} tries: ${typeof r.error.code === 'string' ? r.error.code : 'internal'}: ${typeof r.error.message === 'string' ? r.error.message : ''}`.slice(0, 500)),
        amount: null,
        since: r.given_up_at.toISOString(),
      });
    }
  }
  return items.sort((a, b) => (a.since < b.since ? 1 : a.since > b.since ? -1 : 0));
}

