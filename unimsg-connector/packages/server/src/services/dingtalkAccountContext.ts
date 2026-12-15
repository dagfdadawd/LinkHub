/**
 * 钉钉子进程的隔离边界。只接受服务端已验证的 LinkHub 用户 ID；
 * 不读 query/body 中的 owner、profile 或路径，不改 process.env。
 */
import { existsSync, lstatSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Platform } from '@unimsg/shared';
import { config, runtimeOf } from '../config';
import {
  accountIsolationEnabled, ownerNamespace, platformAccountOwner, platformAccountScope,
} from './platformAccountIsolation';

export const dingtalkAccountsEnabled = accountIsolationEnabled;

export function currentDingtalkOwner(): string | undefined {
  return dingtalkAccountsEnabled() ? platformAccountOwner() : undefined;
}

export function dingtalkAccountScope<T>(ownerId: string, fn: () => T): T {
  if (!dingtalkAccountsEnabled()) return fn();
  if (!ownerId?.trim()) throw new Error('请先登录自己的 LinkHub 账号');
  return platformAccountScope(ownerId, fn);
}

export function requireDingtalkOwner(): string {
  const ownerId = currentDingtalkOwner();
  if (!ownerId) throw new Error('请使用自己的 LinkHub 账号连接钉钉');
  return ownerId;
}

/** 显式演示档和访客实例即使误配隔离开关，也不对接真实平台。 */
export function dingtalkAccountAvailable(): boolean {
  return dingtalkAccountsEnabled()
    && runtimeOf(Platform.DINGTALK).policy !== 'mock'
    && process.env.LINKHUB_REVIEW_SERVER !== '1'
    && process.env.LINKHUB_VISITOR !== '1'
    && !/(?:^|[\\/])fake-dws\.mjs(?:$|["'\s])/i.test(config.identity.dingtalk.bin);
}

/** 除 CLI 自身的配置路径外，keychain/data、缓存、临时目录也必须独立。 */
export interface DwsAccountHome {
  ownerId: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
  bound: () => boolean;
  bind: () => void;
  unbind: () => void;
}

function accountRoot(ownerId: string): string {
  const root = process.env.DATA_DIR?.trim() || config.defaultDataDir;
  if (!root) throw new Error('隔离钉钉需要设置持久化 DATA_DIR');
  return resolve(root, 'dingtalk-accounts', ownerNamespace(ownerId));
}

const BINDING = '.linkhub-device-authorized';

export function hasDingtalkBinding(ownerId: string): boolean {
  return existsSync(join(accountRoot(ownerId), BINDING));
}

function privateDir(path: string): string {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  const st = lstatSync(path);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('钉钉账号隔离目录不可用');
  return path;
}

export function privateDwsHome(ownerId: string): DwsAccountHome {
  const cwd = accountRoot(ownerId);
  privateDir(resolve(cwd, '..'));
  privateDir(cwd);
  const tmp = privateDir(join(cwd, 'tmp'));
  // 白名单：避免 DWS_PROFILE、访问令牌、机器密钥或其他服务的配置进入子进程。
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'PATHEXT', 'LANG', 'LC_ALL', 'TZ',
    'SSL_CERT_FILE', 'SSL_CERT_DIR', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY',
    'https_proxy', 'http_proxy', 'no_proxy']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  Object.assign(env, {
    HOME: cwd, USERPROFILE: cwd, TMP: tmp, TEMP: tmp, TMPDIR: tmp,
    DWS_CONFIG_DIR: privateDir(join(cwd, '.dws')),
    XDG_CONFIG_HOME: privateDir(join(cwd, '.config')),
    XDG_DATA_HOME: privateDir(join(cwd, '.local', 'share')),
    XDG_STATE_HOME: privateDir(join(cwd, '.local', 'state')),
    XDG_CACHE_HOME: privateDir(join(cwd, '.cache')),
    XDG_RUNTIME_DIR: privateDir(join(cwd, 'run')),
    APPDATA: privateDir(join(cwd, 'AppData', 'Roaming')),
    LOCALAPPDATA: privateDir(join(cwd, 'AppData', 'Local')),
  });
  const marker = join(cwd, BINDING);
  // 空目录不承认任何继承来的登录状态；本账号必须先走完设备码登录，授权标记不存凭据。
  return {
    ownerId, cwd, env,
    bound: () => existsSync(marker),
    bind: () => writeFileSync(marker, 'v1\n', { mode: 0o600 }),
    unbind: () => rmSync(marker, { force: true }),
  };
}
