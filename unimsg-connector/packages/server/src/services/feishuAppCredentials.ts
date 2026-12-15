/**
 * 账号隔离档：每个 LinkHub 账号可以填写自己组织的飞书应用凭据（App ID / App Secret）。
 * 存在 <DATA_DIR>/feishu-accounts/<owner 命名空间>.app.json，仅本账号使用。
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config } from '../config';
import { ownerNamespace } from './platformAccountIsolation';

export interface FeishuAppCredentials { appId: string; appSecret: string }

function baseDir(): string {
  return join(dirname(config.feishuAuth.tokenFile), 'feishu-accounts');
}
function fileOf(ownerId: string): string {
  return join(baseDir(), `${ownerNamespace(ownerId)}.app.json`);
}

export function loadFeishuAppCredentials(ownerId: string): FeishuAppCredentials | undefined {
  try {
    const raw = JSON.parse(readFileSync(fileOf(ownerId), 'utf8')) as Partial<FeishuAppCredentials>;
    if (raw && typeof raw.appId === 'string' && raw.appId && typeof raw.appSecret === 'string' && raw.appSecret) {
      return { appId: raw.appId, appSecret: raw.appSecret };
    }
  } catch { /* 没有或损坏都按未配置处理 */ }
  return undefined;
}

export function saveFeishuAppCredentials(ownerId: string, creds: FeishuAppCredentials): void {
  mkdirSync(baseDir(), { recursive: true });
  writeFileSync(fileOf(ownerId), JSON.stringify(creds), { encoding: 'utf8', mode: 0o600 });
}
