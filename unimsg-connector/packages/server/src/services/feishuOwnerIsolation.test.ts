/**
 * 账号隔离档 · 飞书本人身份按 LinkHub 账号隔离。
 *
 * 覆盖：
 *  - 令牌文件与飞书应用凭据按 owner 命名空间存放，A/B 的 FeishuUserAuth 实例、令牌、
 *    authorizeUrl 里的 client_id 互不串号；
 *  - feishuOwnerReady() 只认「本账号有可授权凭据 + 令牌 active/refreshable」；
 *  - 隔离档 listAccounts() / sendCapabilities() 固定含 FEISHU，状态随账号变化；
 *  - 隔离档发送守卫（isMock / assertRealSendable / assertIdentityUsable）与就绪一致；
 *  - 非隔离档不进入隔离分支：仍用全局令牌文件与全局 runtime 判定。
 *
 * 不访问网络、不启动真实轮询/子进程：只写临时目录下的令牌/凭据文件。
 */
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Platform } from '@unimsg/shared';
import { config } from '../config';
import {
  feishuOwnerReady, feishuUserAuth, resetFeishuUserAuthCache,
} from '../connectors/feishuUserAuth';
import { assertRealSendable, isMock } from '../connectors/base';
import { resetDingtalkPersonalClientCache } from '../connectors/dingtalkPersonal';
import { resetSelfUserInfoCache } from '../connectors/feishuUserReceive';
import {
  assertIdentityUsable, identityChannelsReal, resetIdentityCaches,
} from './identity';
import { listAccounts } from './account';
import { sendCapabilities } from './outbound';
import { saveFeishuAppCredentials } from './feishuAppCredentials';
import {
  ownerNamespace, platformAccountScope, platformAccountOwner,
} from './platformAccountIsolation';
import { makeTempDir } from '../utils/tempDir';

const OWNER_A = 'owner-alpha';
const OWNER_B = 'owner-beta';
const OWNER_C = 'owner-gamma';

const dirs: string[] = [];
let savedEnv: { isolation: string | undefined; dataDir: string | undefined };
const original = {
  tokenFile: config.feishuAuth.tokenFile,
  sendAs: config.feishuAuth.sendAs,
  redirectUri: config.feishuAuth.redirectUri,
  appId: config.platforms.feishu.appId,
  appSecret: config.platforms.feishu.appSecret,
  policy: config.identity.feishu.policy,
  memoryOnly: config.memoryOnly,
  runtime: Object.values(Platform).map((platform) => [platform, { ...config.runtime[platform] }] as const),
};

function resetCaches(): void {
  resetFeishuUserAuthCache();
  resetIdentityCaches();
  resetSelfUserInfoCache();
  resetDingtalkPersonalClientCache();
}

function ownerTokenFile(ownerId: string): string {
  return join(dirname(config.feishuAuth.tokenFile), 'feishu-accounts', `${ownerNamespace(ownerId)}.json`);
}

function writeOwnerToken(
  ownerId: string,
  appId: string,
  accessToken: string,
  patch: Record<string, unknown> = {},
): void {
  const file = ownerTokenFile(ownerId);
  mkdirSync(dirname(file), { recursive: true });
  const now = Date.now();
  writeFileSync(file, JSON.stringify({
    appId,
    accessToken,
    refreshToken: `${accessToken}-refresh`,
    accessExpiresAt: now + 7200_000,
    refreshExpiresAt: now + 604800_000,
    authorizedAt: new Date(now).toISOString(),
    ...patch,
  }), 'utf8');
}

function feishuAccount(ownerId: string) {
  return platformAccountScope(ownerId, () => {
    const accounts = listAccounts();
    const feishu = accounts.find((account) => account.platform === Platform.FEISHU);
    assert.ok(feishu, '隔离档账号列表必须包含飞书');
    return {
      accounts,
      feishu,
      identity: feishu.identity,
      ready: feishuOwnerReady(),
      capabilities: sendCapabilities(),
      real: identityChannelsReal(Platform.FEISHU),
      mock: isMock(Platform.FEISHU),
    };
  });
}

before(() => {
  savedEnv = {
    isolation: process.env.LINKHUB_ACCOUNT_ISOLATION,
    dataDir: process.env.DATA_DIR,
  };
  process.env.LINKHUB_ACCOUNT_ISOLATION = 'true';
  config.feishuAuth.sendAs = 'auto';
  config.feishuAuth.redirectUri = 'http://127.0.0.1:0/api/feishu/oauth/callback';
  config.identity.feishu.policy = 'auto';
  config.memoryOnly = false;
  // 隔离档钉钉不在本文件测试范围；设为 mock 避免任何 dws 探测/子进程。
  config.runtime[Platform.DINGTALK].policy = 'mock';
  config.runtime[Platform.DINGTALK].mode = 'mock';
});

beforeEach(() => {
  // 每个用例独立临时目录：令牌 / 凭据 / 邮箱存储互不污染。
  const root = makeTempDir('linkhub-feishu-owner-');
  dirs.push(root);
  process.env.DATA_DIR = root;
  process.env.LINKHUB_ACCOUNT_ISOLATION = 'true';
  config.feishuAuth.tokenFile = join(root, 'token.json');
  // 测试自洽：不依赖本机 .env；隔离档只认各账号自己的应用凭据。
  config.platforms.feishu.appId = '';
  config.platforms.feishu.appSecret = '';
  resetCaches();
});

after(() => {
  resetCaches();
  config.feishuAuth.tokenFile = original.tokenFile;
  config.feishuAuth.sendAs = original.sendAs;
  config.feishuAuth.redirectUri = original.redirectUri;
  config.platforms.feishu.appId = original.appId;
  config.platforms.feishu.appSecret = original.appSecret;
  config.identity.feishu.policy = original.policy;
  config.memoryOnly = original.memoryOnly;
  for (const [platform, snapshot] of original.runtime) Object.assign(config.runtime[platform], snapshot);
  if (savedEnv.isolation === undefined) delete process.env.LINKHUB_ACCOUNT_ISOLATION;
  else process.env.LINKHUB_ACCOUNT_ISOLATION = savedEnv.isolation;
  if (savedEnv.dataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = savedEnv.dataDir;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 7, retryDelay: 100 });
});

test('隔离档：A/B 各自使用自己的令牌文件、令牌与应用凭据，互不串号', async () => {
  saveFeishuAppCredentials(OWNER_A, { appId: 'cli_owner_a', appSecret: 'secret-a' });
  saveFeishuAppCredentials(OWNER_B, { appId: 'cli_owner_b', appSecret: 'secret-b' });
  writeOwnerToken(OWNER_A, 'cli_owner_a', 'token-a');
  // 故意把 A 的令牌记录放到 B 名下：记录里的 appId 不属于 B 的应用，B 不能借此就绪。
  writeOwnerToken(OWNER_B, 'cli_owner_a', 'token-a');

  const snapA = platformAccountScope(OWNER_A, () => {
    const auth = feishuUserAuth();
    return { auth, tokenFile: auth.tokenFile, status: auth.status(), ready: feishuOwnerReady(), url: auth.authorizeUrl('state') };
  });
  const snapB = platformAccountScope(OWNER_B, () => {
    const auth = feishuUserAuth();
    return { auth, tokenFile: auth.tokenFile, status: auth.status(), ready: feishuOwnerReady(), url: auth.authorizeUrl('state') };
  });

  // 令牌文件按 owner 命名空间分开
  assert.equal(snapA.tokenFile, ownerTokenFile(OWNER_A));
  assert.equal(snapB.tokenFile, ownerTokenFile(OWNER_B));
  assert.notEqual(snapA.tokenFile, snapB.tokenFile);
  assert.equal(snapA.ready, true);
  assert.equal(snapA.status.state, 'active');
  assert.equal(snapB.ready, false, 'B 不能因为 A 的令牌文件/令牌内容而就绪');
  assert.equal(snapB.status.state, 'invalid', '令牌 appId 与 B 的应用凭据不符时应视为无效');

  // 应用凭据也按账号隔离：授权 URL 的 client_id 取自各自保存的 App ID
  assert.equal(new URL(snapA.url).searchParams.get('client_id'), 'cli_owner_a');
  assert.equal(new URL(snapB.url).searchParams.get('client_id'), 'cli_owner_b');

  // 实例缓存按 owner 分槽：同账号复用，跨账号不共用
  assert.equal(platformAccountScope(OWNER_A, () => feishuUserAuth()), snapA.auth);
  assert.notEqual(snapB.auth, snapA.auth);

  // B 换上属于自己的令牌后即可用，且两账号取到的 access_token 各不相同
  writeOwnerToken(OWNER_B, 'cli_owner_b', 'token-b');
  assert.equal(platformAccountScope(OWNER_B, () => feishuOwnerReady()), true);
  assert.equal(platformAccountScope(OWNER_B, () => feishuUserAuth().status().state), 'active');
  const [tokenA, tokenB] = await Promise.all([
    platformAccountScope(OWNER_A, () => feishuUserAuth().accessToken()),
    platformAccountScope(OWNER_B, () => feishuUserAuth().accessToken()),
  ]);
  assert.equal(tokenA, 'token-a');
  assert.equal(tokenB, 'token-b');
  assert.notEqual(tokenA, tokenB);

  // 不在账号作用域时隔离档不就绪
  assert.equal(feishuOwnerReady(), false);
  assert.equal(platformAccountOwner(), undefined);
});

test('隔离档：listAccounts / sendCapabilities / 发送守卫随账号就绪状态变化', () => {
  saveFeishuAppCredentials(OWNER_A, { appId: 'cli_owner_a', appSecret: 'secret-a' });
  saveFeishuAppCredentials(OWNER_B, { appId: 'cli_owner_b', appSecret: 'secret-b' });
  writeOwnerToken(OWNER_A, 'cli_owner_a', 'token-a');

  // A：已授权 → 飞书真实可用
  const a = feishuAccount(OWNER_A);
  assert.deepEqual(a.accounts.map((account) => account.platform), [
    Platform.DINGTALK, Platform.MAIL, Platform.FEISHU,
  ]);
  assert.equal(a.accounts.some((account) => account.platform === Platform.WECHAT), false);
  assert.equal(a.ready, true);
  assert.equal(a.feishu.configured, true);
  assert.equal(a.feishu.mode, 'real');
  assert.equal(a.feishu.canSend, true);
  assert.equal(a.feishu.canReceive, true);
  assert.ok(a.identity);
  assert.equal(a.identity.policy, 'user');
  assert.equal(a.identity.effectiveSend, 'user');
  assert.equal(a.identity.botAvailable, false);
  assert.equal(a.identity.user.linked, true);
  assert.match(a.identity.user.hint, /已连接飞书本人账号/);
  assert.equal(a.real, true);
  assert.equal(a.mock, false);
  assert.deepEqual(a.capabilities.map((cap) => cap.platform), [
    Platform.DINGTALK, Platform.MAIL, Platform.FEISHU,
  ]);
  assert.equal(a.capabilities.find((cap) => cap.platform === Platform.FEISHU)?.mode, 'real');
  assert.doesNotMatch(JSON.stringify(a.accounts), /token-a|secret-a/, '账号视图不得下发令牌/密钥');

  // B：已填应用凭据但未授权 → 飞书 Mock，身份提示去连接
  const b = feishuAccount(OWNER_B);
  assert.equal(b.ready, false);
  assert.equal(b.feishu.configured, false);
  assert.equal(b.feishu.mode, 'mock');
  assert.equal(b.feishu.canSend, false);
  assert.equal(b.feishu.canReceive, false);
  assert.ok(b.identity);
  assert.equal(b.identity.policy, 'user');
  assert.equal(b.identity.effectiveSend, 'user', '隔离档飞书只使用本人身份，不静默回退机器人');
  assert.equal(b.identity.botAvailable, false);
  assert.equal(b.identity.user.linked, false);
  assert.equal(b.identity.user.state, 'not_linked');
  assert.equal(b.identity.user.canLink, true);
  assert.match(b.identity.user.hint, /连接账号 → 飞书/);
  assert.equal(b.real, false);
  assert.equal(b.mock, true);
  assert.equal(b.capabilities.find((cap) => cap.platform === Platform.FEISHU)?.mode, 'mock');

  // 发送守卫：未就绪时拒绝真实发送，已就绪时放行
  assert.doesNotThrow(() => platformAccountScope(OWNER_A, () => assertRealSendable(Platform.FEISHU)));
  assert.throws(
    () => platformAccountScope(OWNER_B, () => assertRealSendable(Platform.FEISHU)),
    /连接账号 → 飞书/,
  );
  assert.doesNotThrow(() => platformAccountScope(OWNER_A, () => assertIdentityUsable(Platform.FEISHU, 'user')));
  assert.throws(
    () => platformAccountScope(OWNER_B, () => assertIdentityUsable(Platform.FEISHU, 'user')),
    /只能用当前账号的飞书本人身份发送/,
  );
  assert.throws(
    () => platformAccountScope(OWNER_A, () => assertIdentityUsable(Platform.FEISHU, 'bot')),
    /只能用当前账号的飞书本人身份发送/,
    '隔离档飞书不接受机器人身份',
  );

  // 未填应用凭据的账号：身份不可用，明确引导先填 App ID / App Secret
  const c = feishuAccount(OWNER_C);
  assert.equal(c.ready, false);
  assert.equal(c.identity?.user.state, 'unavailable');
  assert.equal(c.identity?.user.canLink, false);
  assert.match(c.identity?.user.hint ?? '', /连接账号 → 飞书/);
  assert.match(c.identity?.user.hint ?? '', /App ID 和 App Secret/);

  // B 换上自己的有效令牌 → B 变真实；A 的令牌过期后 A 变 Mock，互不影响
  writeOwnerToken(OWNER_B, 'cli_owner_b', 'token-b');
  const bReady = feishuAccount(OWNER_B);
  assert.equal(bReady.ready, true);
  assert.equal(bReady.feishu.mode, 'real');
  assert.equal(bReady.feishu.canSend, true);
  assert.equal(bReady.identity?.user.linked, true);
  assert.equal(bReady.identity?.user.state, 'linked');
  assert.match(bReady.identity?.user.hint ?? '', /已连接飞书本人账号/);
  assert.equal(bReady.capabilities.find((cap) => cap.platform === Platform.FEISHU)?.mode, 'real');
  assert.equal(bReady.mock, false);

  // access_token 过期但 refresh_token 仍有效 → refreshable 仍算就绪
  writeOwnerToken(OWNER_A, 'cli_owner_a', 'token-a', {
    accessExpiresAt: Date.now() - 60_000,
    refreshToken: 'refresh-a',
    refreshExpiresAt: Date.now() + 3600_000,
  });
  assert.equal(platformAccountScope(OWNER_A, () => feishuUserAuth().status().state), 'refreshable');
  assert.equal(platformAccountScope(OWNER_A, () => feishuOwnerReady()), true);
  assert.equal(feishuAccount(OWNER_A).feishu.mode, 'real');

  // access/refresh 都过期 → A 不再是真实通道，B 不受影响
  writeOwnerToken(OWNER_A, 'cli_owner_a', 'token-a', {
    accessExpiresAt: Date.now() - 60_000,
    refreshToken: 'refresh-a',
    refreshExpiresAt: Date.now() - 60_000,
  });
  assert.equal(platformAccountScope(OWNER_A, () => feishuUserAuth().status().state), 'expired');
  const aExpired = feishuAccount(OWNER_A);
  assert.equal(aExpired.ready, false);
  assert.equal(aExpired.feishu.mode, 'mock');
  assert.equal(aExpired.feishu.canSend, false);
  assert.equal(aExpired.identity?.user.linked, false);
  assert.equal(aExpired.identity?.user.state, 'expired');
  assert.equal(aExpired.capabilities.find((cap) => cap.platform === Platform.FEISHU)?.mode, 'mock');
  assert.equal(aExpired.mock, true);
  assert.throws(
    () => platformAccountScope(OWNER_A, () => assertIdentityUsable(Platform.FEISHU, 'user')),
    /只能用当前账号的飞书本人身份发送/,
  );
  assert.equal(platformAccountScope(OWNER_B, () => feishuOwnerReady()), true, 'A 过期不影响 B');
});

test('非隔离档：不进入隔离分支，仍用全局令牌文件与全局 runtime 判定', () => {
  const previousIsolation = process.env.LINKHUB_ACCOUNT_ISOLATION;
  delete process.env.LINKHUB_ACCOUNT_ISOLATION;
  const runtimeBefore = Object.values(Platform).map(
    (platform) => [platform, { ...config.runtime[platform] }] as const,
  );
  try {
    // 其他平台强制 mock，避免非隔离路径触发真实探测/桥探针；飞书按全局 real 配置。
    for (const platform of Object.values(Platform)) {
      Object.assign(config.runtime[platform], {
        mode: 'mock', policy: 'mock', canSend: false, canReceive: false, configured: false,
      });
    }
    Object.assign(config.runtime[Platform.FEISHU], {
      mode: 'real', policy: 'real', canSend: true, canReceive: true, configured: true,
    });
    config.platforms.feishu.appId = 'cli_global';
    config.platforms.feishu.appSecret = 'global-secret';
    config.identity.feishu.policy = 'auto';
    const globalTokenFile = config.feishuAuth.tokenFile;
    writeFileSync(globalTokenFile, JSON.stringify({
      appId: 'cli_global',
      accessToken: 'global-token',
      refreshToken: 'global-refresh',
      accessExpiresAt: Date.now() + 7200_000,
      refreshExpiresAt: Date.now() + 604800_000,
      authorizedAt: new Date().toISOString(),
    }), 'utf8');
    resetCaches();

    // 非隔离档：账号作用域是 no-op，仍读全局令牌文件
    const auth = platformAccountScope(OWNER_A, () => feishuUserAuth());
    assert.equal(auth.tokenFile, globalTokenFile, '非隔离档不使用按账号的令牌文件');
    assert.equal(platformAccountScope(OWNER_A, () => feishuOwnerReady()), false);
    assert.equal(feishuOwnerReady(), false, '非隔离档 feishuOwnerReady 恒为 false');
    // 通道真实性仍由全局 runtime 决定
    assert.equal(identityChannelsReal(Platform.FEISHU), true);
    assert.equal(isMock(Platform.FEISHU), false);

    const accounts = listAccounts();
    assert.deepEqual(
      accounts.map((account) => account.platform).sort(),
      [...Object.values(Platform)].sort(),
      '非隔离档返回全部平台（含微信）',
    );
    const feishu = accounts.find((account) => account.platform === Platform.FEISHU);
    assert.ok(feishu);
    assert.equal(feishu.mode, 'real');
    assert.equal(feishu.identity?.user.linked, true);
    assert.equal(feishu.identity?.policy, 'auto', '非隔离档保留全局身份策略，不强制 user');
    assert.match(feishu.identity?.user.hint ?? '', /已连接飞书本人身份/);
    assert.doesNotMatch(feishu.identity?.user.hint ?? '', /连接账号 → 飞书/);

    const caps = sendCapabilities();
    assert.deepEqual(
      caps.map((cap) => cap.platform).sort(),
      [...Object.values(Platform)].sort(),
      '非隔离档返回全部平台能力',
    );
    assert.equal(caps.find((cap) => cap.platform === Platform.FEISHU)?.mode, 'real');
  } finally {
    if (previousIsolation === undefined) delete process.env.LINKHUB_ACCOUNT_ISOLATION;
    else process.env.LINKHUB_ACCOUNT_ISOLATION = previousIsolation;
    for (const [platform, snapshot] of runtimeBefore) Object.assign(config.runtime[platform], snapshot);
    config.platforms.feishu.appId = '';
    config.platforms.feishu.appSecret = '';
    resetCaches();
  }
});
