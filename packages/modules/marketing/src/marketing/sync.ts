// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import { secrets } from '@mados/db';
import { DueEvent, takeDue } from '@mados/engine';
import { EXAMPLE_ID, Id, dbOf, kept, one, placeOf, recordTool, rows, type Place } from '@mados/record-core';
import { mergeFieldUses } from '@mados/shared';
import { uuidv7, type AnyTool, type ToolContext } from '@mados/tools';
import type { ClientBase } from 'pg';
import * as z from 'zod';
import { changeRow, insertRow, isoOrNull, logChange, sameStored, type Row } from '../objects.ts';
import { answerOf, type Thrown } from '../outside.ts';
import type { SocialNetwork } from '../providers.ts';
import { accountRevoked, keepAccountSync, SYNC_TOOL } from './accounts.ts';
import { rollUp, targetFailed } from './dispatch.ts';
import { CAMPAIGN, MARKETING, SOCIAL_TOKEN, TARGET, commentFailedKey, contentOf, versionFor, type Networks } from './common.ts';
import { postField } from './post-values.ts';
import { forgetStale, planForget } from './forget.ts';

function figuresChanged(context: ToolContext, postId: string, account: Row, publishedAt: string, figures: Readonly<Record<string, number>>): void {
  context.activity.event({
    type: 'marketing.social-post.figures',
    schemaVersion: 1,
    data: { postId, accountId: account.id, network: String(account['network']), publishedAt, figures: { ...figures } },
  });
}

function commentFailed(context: ToolContext, account: Row, networks: Networks, target: Row, reason: string): void {
  const campaignId = String(target['campaign_id']);
  const label = networks.get(String(account['network']))?.label ?? 'the network';
  const url = typeof target['url'] === 'string' && target['url'] !== '' ? target['url'] : null;
  context.activity.event({
    type: 'marketing.social-post.comment-failed',
    schemaVersion: 1,
    data: {
      postId: campaignId,
      accountId: account.id,
      reason,
      attention: {
        key: commentFailedKey(campaignId, account.id),
        kind: 'social-comment-failed',
        title: `The first comment did not post on ${String(account['name'])}`,
        detail: `${reason} The post itself is live; add the comment on ${label}.`,
        about: { kind: CAMPAIGN.kind, id: campaignId },
        fix: { label: 'Open the post', tool: null, input: null, url },
        right: { module: MARKETING, action: 'publish' },
      },
    },
  });
}

export type PostsRead = Awaited<ReturnType<SocialNetwork['posts']>> | Thrown;

export interface PostsAsk {
  accountId: string;
  network: SocialNetwork;
  token: string;
  ref: string;
  since: string | undefined;
}

export async function postsAsk(db: ClientBase, networks: Networks, account: Row): Promise<PostsAsk | null> {
  const network = networks.get(String(account['network']));
  const secretId = account['token_secret_id'];
  if (!network || account['status'] !== 'connected' || typeof secretId !== 'string') return null;
  const token = await secrets.get(db, secretId, SOCIAL_TOKEN);
  if (token === null) return null;
  const oldest = await one<{ at: string | null }>(
    db,
    `SELECT min(t.published_at) AS at FROM campaign_targets t
      WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.social_account_id = $3 AND t.external_id IS NOT NULL
        AND (t.status = 'published' OR (t.status = 'removed' AND EXISTS (
          SELECT 1 FROM campaigns c WHERE c.sub_account_id = t.sub_account_id AND c.account_id = t.account_id AND c.id = t.campaign_id
            AND c.outside AND c.deleted_at IS NULL)))`,
    [account['sub_account_id'], account['account_id'], account.id],
  );
  return { accountId: account.id, network, token, ref: String(account['external_ref']), since: isoOrNull(oldest?.at) ?? undefined };
}

/** @outside */
export async function readPosts(asks: readonly PostsAsk[]): Promise<Map<string, PostsRead>> {
  const out = new Map<string, PostsRead>();
  for (const a of asks) out.set(a.accountId, await answerOf(() => a.network.posts(a.token, a.ref, a.since)));
  return out;
}

export async function syncAccount(
  context: ToolContext,
  db: ClientBase,
  place: Place,
  networks: Networks,
  account: Row,
  answer: PostsRead | undefined,
  options: { forget?: boolean } = {},
): Promise<{ captured: number; updated: number; removed: number; revoked: boolean }> {
  const zero = { captured: 0, updated: 0, removed: 0, revoked: false };
  if (answer === undefined || account['status'] !== 'connected') return zero;
  if (!answer.ok) {
    if (answer.revoked) {
      await accountRevoked(context, db, place, networks, account, answer.reason);
      return { ...zero, revoked: true };
    }
    return zero;
  }
  const readTo = answer.readTo === undefined ? null : Date.parse(answer.readTo);
  const read = (publishedAt: unknown): boolean => {
    if (readTo === null) return true;
    const at = isoOrNull(publishedAt);
    return at !== null && Number.isFinite(readTo) && Date.parse(at) >= readTo;
  };
  const targets = await rows<Row>(db, `SELECT * FROM campaign_targets WHERE sub_account_id = $1 AND account_id = $2 AND social_account_id = $3 AND external_id IS NOT NULL FOR UPDATE`, [
    place.subAccountId,
    place.accountId,
    account.id,
  ]);
  const captured = await rows<Row>(db, `SELECT * FROM campaigns WHERE sub_account_id = $1 AND account_id = $2 AND outside AND $3 = ANY (account_ids) FOR UPDATE`, [place.subAccountId, place.accountId, account.id]);
  const capturedByExternalId = new Map(captured.map((campaign) => [campaign['external_id'], campaign]));
  const capturedIds = new Set(captured.map((campaign) => campaign.id));
  const ours = targets.filter((target) => !capturedIds.has(String(target['campaign_id'])));
  const targetByCampaign = new Map(targets.map((target) => [String(target['campaign_id']), target]));
  const inFlight = await rows<{ content: unknown; campaign_id: string; social_account_id: string }>(
    db,
    `SELECT c.content, t.campaign_id, t.social_account_id FROM campaign_targets t JOIN campaigns c ON c.sub_account_id = t.sub_account_id AND c.account_id = t.account_id AND c.id = t.campaign_id
      WHERE t.sub_account_id = $1 AND t.account_id = $2 AND t.social_account_id = $3 AND t.status IN ('queued', 'unknown')`,
    [place.subAccountId, place.accountId, account.id],
  );
  const ourTexts = inFlight.map((f) => oursAsSent(versionFor(contentOf({ id: f.campaign_id, version: 1, content: f.content }), f.social_account_id).text));
  const seen = new Set<string>();
  const out = { ...zero };
  const network = networks.get(String(account['network']));
  const keeps = network?.keeps !== undefined;
  for (const post of answer.posts) {
    seen.add(post.id);
    const mine = ours.find((t) => t['external_id'] === post.id) ?? (post.sentAs === undefined ? undefined : ours.find((t) => t['external_id'] === post.sentAs));
    if (mine) {
      const fallback = network?.postUrl(String(account['external_ref']), post.id);
      const linkChanged = mine['external_id'] !== post.id || (mine['url'] === fallback && post.url !== fallback);
      if (linkChanged) {
        const { row } = await changeRow(context, db, place, TARGET, mine, { external_id: post.id, url: post.url }, { observed: true });
        Object.assign(mine, row);
      }
      const figuresDiffer = !sameStored(mine['figures'] ?? {}, post.figures);
      if (figuresDiffer) {
        await db.query('UPDATE campaign_targets SET figures = $4 WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, mine.id, JSON.stringify(post.figures)]);
        figuresChanged(context, String(mine['campaign_id']), account, post.publishedAt, post.figures);
      }
      if (linkChanged || figuresDiffer) out.updated++;
      continue;
    }
    const externalId = `${account.id}:${post.id}`;
    const known = capturedByExternalId.get(externalId);
    if (known) {
      const held = known['content'] !== null && typeof known['content'] === 'object' ? (known['content'] as Record<string, unknown>)['text'] : undefined;
      if (keeps && typeof held === 'string' && held !== post.text) {
        await db.query(`UPDATE campaigns SET content = jsonb_set(content, '{text}', to_jsonb($4::text)), updated_at = now() WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, known.id, post.text]);
      }
      const target = targetByCampaign.get(known.id);
      if (!sameStored(known['figures'] ?? {}, post.figures) || known['status'] === 'removed' || (target && (target['status'] === 'removed' || !sameStored(target['figures'] ?? {}, post.figures)))) {
        await db.query(`UPDATE campaigns SET figures = $4, status = 'published' WHERE sub_account_id = $1 AND account_id = $2 AND id = $3`, [place.subAccountId, place.accountId, known.id, JSON.stringify(post.figures)]);
        await db.query(`UPDATE campaign_targets SET figures = $4, status = 'published' WHERE sub_account_id = $1 AND account_id = $2 AND campaign_id = $3`, [place.subAccountId, place.accountId, known.id, JSON.stringify(post.figures)]);
        figuresChanged(context, known.id, account, post.publishedAt, post.figures);
        out.updated++;
      }
      continue;
    }
    if (ourTexts.some((ours) => ours(post.text))) continue;
    const row = await insertRow(db, place, CAMPAIGN, {
      id: uuidv7(),
      type: 'social',
      status: 'published',
      scheduled_at: null,
      content: { text: post.text, media: [], link: null, firstComment: null, versions: {} },
      account_ids: [account.id],
      outside: true,
      external_id: externalId,
      figures: post.figures,
      published_at: post.publishedAt,
      created_by: `network:${String(account['network'])}`,
    });
    await insertRow(db, place, TARGET, { id: uuidv7(), campaign_id: row.id, social_account_id: account.id, status: 'published', external_id: post.id, url: post.url, published_at: post.publishedAt, figures: post.figures });
    logChange(context, CAMPAIGN, null, row);
    context.activity.event({ type: 'marketing.social-post.captured', schemaVersion: 1, data: { postId: row.id, accountId: account.id } });
    if (Object.keys(post.figures).length > 0) figuresChanged(context, row.id, account, post.publishedAt, post.figures);
    out.captured++;
  }
  const seenHere = new Set([...seen].map((id) => `${account.id}:${id}`));
  for (const c of captured) {
    if (c['status'] !== 'removed' && !seenHere.has(String(c['external_id'])) && read(c['published_at'])) {
      await changeRow(context, db, place, CAMPAIGN, c, { status: 'removed' });
      const target = targetByCampaign.get(c.id);
      if (target) await changeRow(context, db, place, TARGET, target, { status: 'removed' });
      out.removed++;
    }
  }
  for (const failed of answer.failed ?? []) {
    const t = ours.find((o) => o['external_id'] === failed.sentAs && o['status'] === 'published');
    if (!t) continue;
    await changeRow(context, db, place, TARGET, t, { status: 'failed', reason: failed.reason });
    seen.add(failed.sentAs);
    targetFailed(context, account, networks, String(t['campaign_id']), failed.reason);
    await rollUp(context, db, place, String(t['campaign_id']), true);
  }
  const base = (id: string) => id.split('~')[0] ?? id;
  for (const failed of answer.commentsFailed ?? []) {
    const t = ours.find((o) => typeof o['external_id'] === 'string' && base(o['external_id']) === base(failed.postId));
    if (t) commentFailed(context, account, networks, t, failed.reason);
  }
  for (const t of ours) {
    if (t['status'] === 'published' && !seen.has(String(t['external_id'])) && read(t['published_at'])) {
      await changeRow(context, db, place, TARGET, t, { status: 'removed' });
      const left = await one<{ n: number }>(db, `SELECT count(*)::int AS n FROM campaign_targets WHERE sub_account_id = $1 AND account_id = $2 AND campaign_id = $3 AND status <> 'removed'`, [
        place.subAccountId,
        place.accountId,
        t['campaign_id'],
      ]);
      if ((left?.n ?? 0) === 0) {
        const post = (await rows<Row>(db, 'SELECT * FROM campaigns WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, t['campaign_id']]))[0];
        if (post && post['outside'] !== true) await changeRow(context, db, place, CAMPAIGN, post, { status: 'removed' });
      }
      out.removed++;
    }
  }
  if (network !== undefined && keeps) {
    if (seen.size > 0) {
      await db.query('UPDATE campaign_targets SET read_at = now() WHERE sub_account_id = $1 AND account_id = $2 AND social_account_id = $3 AND external_id = ANY ($4::text[])', [
        place.subAccountId,
        place.accountId,
        account.id,
        [...seen],
      ]);
    }
    if (options.forget === true) await forgetStale(context, db, place, network, account);
  }
  await db.query('UPDATE social_accounts SET synced_at = now() WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, account.id]);
  return out;
}

export function syncTools(networks: Networks): AnyTool[] {
  const due = recordTool({
    name: SYNC_TOOL,
    title: "Read a social account's posts again",
    description: "For the platform's timers only: every 15 minutes a connected social account's posts are read again at its network.",
    input: DueEvent,
    output: z.object({ accountId: Id.nullable(), captured: z.number().int(), updated: z.number().int(), removed: z.number().int() }),
    tables: ['campaigns', 'campaign_targets', 'social_accounts'],
    actionClass: 'irreversible',
    undo: { none: 'What the network holds stands; its next read changes it.' },
    principals: ['system'],
    permission: { module: MARKETING, action: 'view' },
    copy: { snapshots: 'not-applicable', sharedItems: 'not-applicable' },
    examples: [{ eventId: EXAMPLE_ID, type: 'social-accounts.sync-due', recordKind: null, recordId: null, data: { accountId: EXAMPLE_ID }, activityId: null, occurredAt: '2027-01-18T09:00:00.000Z' }],
    handler: async (input, context) => {
      const db = dbOf(context);
      const place = placeOf(context.tenant);
      const none = { accountId: null, captured: 0, updated: 0, removed: 0 };
      if (!(await takeDue(db, input.eventId))) return kept(context, none);
      const id = typeof input.data['accountId'] === 'string' && Id.safeParse(input.data['accountId']).success ? input.data['accountId'] : null;
      if (id === null) return kept(context, none);
      const account = await one<Row>(db, 'SELECT * FROM social_accounts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, id]);
      if (account?.['status'] === 'needs-reconnect') await planForget(db, context, account, networks.get(String(account['network'])), 'revoked');
      if (!account || account['status'] !== 'connected') return kept(context, none);
      await keepAccountSync(db, context, id);
      const ask = await postsAsk(db, networks, account);
      const answer = ask === null ? undefined : (await context.outside(() => readPosts([ask]), { again: 'reads' })).get(id);
      const tx = dbOf(context);
      const now = await one<Row>(tx, 'SELECT * FROM social_accounts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3 FOR UPDATE', [place.subAccountId, place.accountId, id]);
      if (!now) return kept(context, none);
      const got = await syncAccount(context, tx, place, networks, now, answer, { forget: true });
      const after = await one<{ status: string }>(tx, 'SELECT status FROM social_accounts WHERE sub_account_id = $1 AND account_id = $2 AND id = $3', [place.subAccountId, place.accountId, id]);
      if (after?.status === 'connected') await keepAccountSync(tx, context, id);
      const out = { accountId: id, captured: got.captured, updated: got.updated, removed: got.removed };
      return context.activity.recorded ? out : kept(context, out);
    },
  });
  return [due];
}

function oursAsSent(words: string): (said: string) => boolean {
  if (!words.includes('{{')) return (said) => said === words;
  const parts: string[] = [];
  let from = 0;
  for (const use of mergeFieldUses(words)) {
    if (!postField(use.field)) continue;
    parts.push(words.slice(from, use.index));
    from = use.index + use.whole.length;
  }
  parts.push(words.slice(from));
  if (parts.length === 1 || [...parts.join('').replace(/\s+/g, '')].length < 12) return (said) => said === words;
  const first = parts[0] ?? '';
  const last = parts[parts.length - 1] ?? '';
  return (said) => {
    if (said === words) return true;
    if (said.length < first.length + last.length || !said.startsWith(first) || !said.endsWith(last)) return false;
    const end = said.length - last.length;
    let at = first.length;
    for (const middle of parts.slice(1, -1)) {
      const found = said.indexOf(middle, at);
      if (found < 0 || found + middle.length > end) return false;
      at = found + middle.length;
    }
    return true;
  };
}
