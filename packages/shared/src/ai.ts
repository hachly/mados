// Copyright (c) 2026 Hachly Limited and contributors
// SPDX-License-Identifier: AGPL-3.0-only
// Additional terms: see LICENSE-EXCEPTION.md and NOTICE

import * as z from 'zod';
import { holdsEmail } from './email.ts';

export const AI_FEATURES = ['assistant', 'live-agents', 'workflow-steps', 'routines', 'drafting', 'call-summaries', 'computer-use', 'web-search'] as const;
export type AiFeature = (typeof AI_FEATURES)[number];

export const AI_FEATURE_NAMES: Readonly<Record<AiFeature, string>> = {
  assistant: 'the assistant',
  'live-agents': 'AI agents',
  'workflow-steps': 'workflow AI steps',
  routines: 'Routines',
  drafting: 'drafting',
  'call-summaries': 'call summaries',
  'computer-use': 'computer use',
  'web-search': 'web search',
};

export const AI_REPLY_ESTIMATE = { amountMicros: 30_000, currency: 'USD', description: 'One AI reply, at most a few cents' } as const;

const NOT_MODEL_PARTS = /[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|\+\d[\d\s().-]{5,}\d|^[\d\s().-]{7,}$/i;

export function notModelWords(value: string): boolean {
  return NOT_MODEL_PARTS.test(value) || holdsEmail(value, { stops: /\s/ });
}

export function aiSwitchKey(feature: AiFeature): string {
  return `ai.${feature}`;
}

export function isAiFeature(value: unknown): value is AiFeature {
  return typeof value === 'string' && (AI_FEATURES as readonly string[]).includes(value);
}

export const AI_FEATURES_SWITCHED = 'clients.ai-features.switched';

export interface AiFeaturesSwitched {
  subAccountId: string;
  switches: { feature: AiFeature; on: boolean; setBy: 'account' | 'sub-account' }[];
}

export function aiFeaturesSwitchedOf(data: unknown): AiFeaturesSwitched | null {
  if (data === null || typeof data !== 'object') return null;
  const { subAccountId, switches } = data as { subAccountId?: unknown; switches?: unknown };
  if (typeof subAccountId !== 'string' || !Array.isArray(switches)) return null;
  const out: AiFeaturesSwitched['switches'] = [];
  for (const item of switches as unknown[]) {
    const { feature, on, setBy } = (item ?? {}) as { feature?: unknown; on?: unknown; setBy?: unknown };
    if (!isAiFeature(feature) || typeof on !== 'boolean' || (setBy !== 'account' && setBy !== 'sub-account')) return null;
    out.push({ feature, on, setBy });
  }
  return { subAccountId, switches: out };
}

export const DictationAudio = z.object({
  name: z.string().min(1).max(255),
  contentType: z
    .string()
    .max(100)
    .regex(/^audio\/(webm|ogg|mp4|mpeg|wav|x-wav)(;.*)?$/),
  contentBase64: z
    .string()
    .max(Math.ceil((7 * 1024 * 1024 * 4) / 3) + 4)
    .regex(/^[A-Za-z0-9+/]+={0,2}$/)
    .refine((b64) => b64.length >= 4 && b64.length % 4 === 0, 'A recording, as base64 of at least one byte.'),
});
