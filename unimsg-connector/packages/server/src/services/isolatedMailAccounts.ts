import { createHash } from 'node:crypto';
import { isAbsolute, join } from 'node:path';
import { config } from '../config';
import { inferMailProvider, MAIL_PROVIDER_PRESETS, type MailAccountInput, type MailAccount } from '../config/runtime';
import { MailAccountsError, MailAccountsStore } from './mailAccounts';
import { ownerNamespace } from './platformAccountIsolation';

const stores = new Map<string, MailAccountsStore>();
export const MAX_ISOLATED_MAIL_ACCOUNTS = 4;
export const ISOLATED_MAIL_PROVIDERS = ['qq', 'foxmail', '163', '126', 'yeah', 'gmail', 'outlook', 'icloud'];

/** Arbitrary IMAP/SMTP hosts are deliberately not available on a shared public server. */
export function isolatedMailInput(input: MailAccountInput): MailAccountInput {
  const address = typeof input.address === 'string' ? input.address.trim() : '';
  const provider = inferMailProvider(address, typeof input.provider === 'string' ? input.provider : undefined);
  if (!ISOLATED_MAIL_PROVIDERS.includes(provider) || !MAIL_PROVIDER_PRESETS[provider]) {
    throw new MailAccountsError('共享版只支持列表中的邮箱服务商，不允许自定义邮件服务器', 'validation');
  }
  // Host, port, TLS, folder and key are server-owned. A new address gets a different identity,
  // so a reply to an old mailbox cannot be sent by a new mailbox that reuses its display name.
  return {
    key: 'mb-' + createHash('sha256').update(provider + '\0' + address.toLowerCase()).digest('hex').slice(0, 28),
    provider,
    address,
    authCode: typeof input.authCode === 'string' ? input.authCode : '',
    label: typeof input.label === 'string' ? input.label.trim().slice(0, 64) : undefined,
  };
}

export function isolatedMailStore(ownerId: string): MailAccountsStore {
  const namespace = ownerNamespace(ownerId);
  const dir = (process.env.DATA_DIR ?? '').trim();
  if (!isAbsolute(dir) || config.memoryOnly) {
    throw new Error('账号隔离模式要求设置独立的绝对 DATA_DIR 和持久化存储');
  }
  // Include DATA_DIR in the cache key so an isolated test workspace can never read another workspace.
  const file = join(dir, 'platform-identities', namespace, 'mail-accounts.json');
  let store = stores.get(file);
  if (!store) {
    store = new MailAccountsStore({ file, isolated: true, log: () => undefined, warn: () => undefined });
    store.init();
    stores.set(file, store);
  }
  return store;
}

export function usableIsolatedMail(ownerId?: string): MailAccount[] {
  if (!ownerId || config.mail.enabledExplicit && !config.mail.enabled) return [];
  const store = isolatedMailStore(ownerId);
  return store.snapshot().accounts.flatMap((account) => {
    const fresh = store.accountOf(account.key);
    if (!fresh?.verifiedAt) return [];
    // Re-apply the server-owned endpoint profile to persisted credentials as well.
    let input: MailAccountInput;
    try { input = isolatedMailInput(fresh); } catch { return []; }
    if (input.key !== fresh.key) return [];
    const preset = MAIL_PROVIDER_PRESETS[input.provider!]!;
    return [{ ...fresh, imapHost: preset.imapHost, imapPort: preset.imapPort, imapSecure: preset.imapSecure ?? true,
      smtpHost: preset.smtpHost, smtpPort: preset.smtpPort, smtpSecure: preset.smtpSecure ?? true, folders: ['INBOX'] }];
  });
}
