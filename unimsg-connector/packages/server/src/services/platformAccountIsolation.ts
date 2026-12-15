import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash } from 'node:crypto';
import { Platform } from '@unimsg/shared';

/** Opt in on a clean, session-authenticated deployment. Legacy single-owner instances are unchanged. */
export function accountIsolationEnabled(): boolean {
  return process.env.LINKHUB_ACCOUNT_ISOLATION === 'true';
}

const viewerScope = new AsyncLocalStorage<string>();
export function platformAccountScope<T>(ownerId: string, fn: () => T): T {
  return accountIsolationEnabled() ? viewerScope.run(ownerId, fn) : fn();
}
export function platformAccountOwner(): string | undefined {
  return viewerScope.getStore();
}

export function ownerNamespace(ownerId: string): string {
  if (!ownerId) throw new Error('请先登录自己的 LinkHub 账号');
  return createHash('sha256').update(ownerId).digest('hex');
}

export function scopedExternalId(ownerId: string, externalId: string): string {
  return `lh-owner-v1:${ownerNamespace(ownerId)}:${externalId}`;
}

export function unscopedExternalId(externalId: string): string {
  return externalId.replace(/^lh-owner-v1:[a-f0-9]{64}:/, '');
}

export function hasScopedPlatform(platform: Platform): boolean {
  return accountIsolationEnabled() && (platform === Platform.DINGTALK || platform === Platform.MAIL || platform === Platform.FEISHU);
}
