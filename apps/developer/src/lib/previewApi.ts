/**
 * Developer Portal preview-channels API client (D12, contract-first).
 *
 * Base URL and transport come from devApiRequest (@/lib/devApi): session
 * cookie, 10s timeout, Idempotency-Key on writes, and problem+json errors
 * (404/501/503/network flagged isUnavailable). This module only adds the
 * preview-channel paths; it does not edit devApi.ts.
 *
 * Contract (fixed backend, parallel build):
 * - POST /dev/v1/organizations/:orgId/preview-channels
 *     { agentSlug, version, name? } -> 201 channel
 * - GET  /dev/v1/organizations/:orgId/preview-channels -> { items }
 * - POST /dev/v1/organizations/:orgId/preview-channels/:channelId/close
 *     -> { status: "closed" }
 * - POST /dev/v1/organizations/:orgId/preview-channels/:channelId/invites
 *     { email, ttlDays? } -> { invite, token } (token returned once)
 * - GET  .../preview-channels/:channelId/invites -> { items }
 *
 * Consumer endpoints (storefront, not this portal):
 * POST /v1/preview/:token/redeem and POST /v1/preview/runs. They are not
 * called here; the UI only shows the redeem share path for the invitee.
 */

import { asRecord, devApiRequest } from "./devApi";

export interface PreviewChannel {
  id: string;
  agentSlug: string;
  version: string;
  name?: string;
  status: string;
  createdAt?: string;
}

export interface CreatePreviewChannelBody {
  agentSlug: string;
  version: string;
  name?: string;
}

export interface ClosePreviewChannelResult {
  status: string;
}

export interface PreviewChannelInvite {
  id: string;
  email: string;
  expiresAt?: string;
  redeemedAt?: string | null;
  createdAt?: string;
}

export interface CreatePreviewChannelInviteBody {
  email: string;
  ttlDays?: number;
}

export interface CreatePreviewChannelInviteResult {
  invite: PreviewChannelInvite;
  /** Plaintext token. Returned once at creation; never retrievable again. */
  token: string;
}

function seg(value: string): string {
  return encodeURIComponent(value);
}

/** Normalize `{ items: [...] }` (or a bare array) to `{ items }`. */
function normalizeItems<T>(result: unknown): { items: T[] } {
  if (Array.isArray(result)) {
    return { items: result as T[] };
  }
  const items = asRecord(result)["items"];
  return { items: Array.isArray(items) ? (items as T[]) : [] };
}

/**
 * Path an invitee opens to redeem a token. This is the storefront redeem
 * path the link uses; the developer portal has no redeem page of its own.
 */
export function previewRedeemPath(token: string): string {
  return `/preview/redeem/${token}`;
}

export async function listPreviewChannels(
  orgId: string,
): Promise<{ items: PreviewChannel[] }> {
  const result = await devApiRequest<unknown>(
    `/dev/v1/organizations/${seg(orgId)}/preview-channels`,
  );
  return normalizeItems<PreviewChannel>(result);
}

export async function createPreviewChannel(
  orgId: string,
  body: CreatePreviewChannelBody,
  idempotencyKey?: string,
): Promise<PreviewChannel> {
  const payload: CreatePreviewChannelBody = {
    agentSlug: body.agentSlug,
    version: body.version,
  };
  const name = body.name?.trim();
  if (name) payload.name = name;
  return devApiRequest<PreviewChannel>(
    `/dev/v1/organizations/${seg(orgId)}/preview-channels`,
    { method: "POST", body: payload, idempotencyKey },
  );
}

export async function closePreviewChannel(
  orgId: string,
  channelId: string,
  idempotencyKey?: string,
): Promise<ClosePreviewChannelResult> {
  return devApiRequest<ClosePreviewChannelResult>(
    `/dev/v1/organizations/${seg(orgId)}/preview-channels/${seg(channelId)}/close`,
    { method: "POST", body: {}, idempotencyKey },
  );
}

export async function listPreviewChannelInvites(
  orgId: string,
  channelId: string,
): Promise<{ items: PreviewChannelInvite[] }> {
  const result = await devApiRequest<unknown>(
    `/dev/v1/organizations/${seg(orgId)}/preview-channels/${seg(channelId)}/invites`,
  );
  return normalizeItems<PreviewChannelInvite>(result);
}

export async function createPreviewChannelInvite(
  orgId: string,
  channelId: string,
  body: CreatePreviewChannelInviteBody,
  idempotencyKey?: string,
): Promise<CreatePreviewChannelInviteResult> {
  const payload: CreatePreviewChannelInviteBody = { email: body.email };
  if (body.ttlDays !== undefined) payload.ttlDays = body.ttlDays;
  return devApiRequest<CreatePreviewChannelInviteResult>(
    `/dev/v1/organizations/${seg(orgId)}/preview-channels/${seg(channelId)}/invites`,
    { method: "POST", body: payload, idempotencyKey },
  );
}
