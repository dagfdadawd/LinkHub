/**
 * 账号隔离档 · 飞书应用凭据接口与自助引导（真实 HTTP 入口）。
 *
 * 覆盖：
 *  - GET/POST /api/feishu/oauth/app 必须登录；按登录账号保存，A/B 互不可见；
 *  - 响应只回 configured/appId/hasSecret/redirectUri，绝不回显 App Secret；
 *  - 空值 / 超长等非法入参 400，且不覆盖已保存凭据；
 *  - 隔离 onboarding 的飞书步骤三态：未配置 / 已配置未授权 / 已授权 ready，
 *    并且另一个账号仍然未配置。
 *
 * 全程不访问真实飞书：只写临时目录下的应用凭据/令牌文件，不调用 OAuth/网络。
 */
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Platform } from '@unimsg/shared';
import { createApp } from '../app';
import { config } from '../config';
import { InMemoryRepository } from '../db/repository';
import { connectors } from '../connectors/registry';
import { resetFeishuUserAuthCache } from '../connectors/feishuUserAuth';
import { resetDingtalkPersonalClientCache } from '../connectors/dingtalkPersonal';
import { resetSelfUserInfoCache } from '../connectors/feishuUserReceive';
import { stopAllFeishuAccounts } from '../services/feishuAccounts';
import { resetIdentityCaches } from '../services/identity';
import { ownerNamespace } from '../services/platformAccountIsolation';
import { LlmService } from '../services/llm';
import { MessageService } from '../services/message';
import { OcrService } from '../services/ocr';
import { RateLimiter } from '../services/rateLimiter';
import { UserStore } from '../services/users';
import { makeTempDir } from '../utils/tempDir';
import { resetAuthRateLimit, setUserStore } from './auth';
import { resetFeishuOAuthStates } from './feishuOAuth';

interface RegisteredUser { id: string; token: string }
interface TestServer {
  base: string;
  users: { alpha: RegisteredUser; beta: RegisteredUser; validator: RegisteredUser; onboard: RegisteredUser; peer: RegisteredUser };
  raw: (path: string, token?: string, body?: unknown) => Promise<{ status: number; json: any; text: string }>;
  call: (path: string, token?: string, body?: unknown) => Promise<any>;
}

const PASSWORD = 'fixture-only!123';
const savedEnv = {
  isolation: process.env.LINKHUB_ACCOUNT_ISOLATION,
  dataDir: process.env.DATA_DIR,
};
const original = {
  tokenFile: config.feishuAuth.tokenFile,
  redirectUri: config.feishuAuth.redirectUri,
  sendAs: config.feishuAuth.sendAs,
  appId: config.platforms.feishu.appId,
  appSecret: config.platforms.feishu.appSecret,
  policy: config.identity.feishu.policy,
  memoryOnly: config.memoryOnly,
  runtime: Object.values(Platform).map((platform) => [platform, { ...config.runtime[platform] }] as const),
};

let root = '';
let server: http.Server;
let ctx: TestServer;

function resetCaches(): void {
  resetFeishuUserAuthCache();
  resetIdentityCaches();
  resetSelfUserInfoCache();
  resetDingtalkPersonalClientCache();
}

/** 飞书应用凭据/令牌文件目录：<tokenFile 同目录>/feishu-accounts/ */
function feishuDir(): string {
  return join(dirname(config.feishuAuth.tokenFile), 'feishu-accounts');
}
function appFile(ownerId: string): string {
  return join(feishuDir(), `${ownerNamespace(ownerId)}.app.json`);
}
function ownerTokenFile(ownerId: string): string {
  return join(feishuDir(), `${ownerNamespace(ownerId)}.json`);
}
function writeOwnerToken(ownerId: string, appId: string, accessToken: string): void {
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
  }), 'utf8');
}

before(async () => {
  root = makeTempDir('linkhub-feishu-app-');
  process.env.LINKHUB_ACCOUNT_ISOLATION = 'true';
  process.env.DATA_DIR = root;
  config.memoryOnly = false;
  config.feishuAuth.tokenFile = join(root, 'token.json');
  config.feishuAuth.redirectUri = 'http://127.0.0.1:0/api/feishu/oauth/callback';
  config.feishuAuth.sendAs = 'auto';
  config.identity.feishu.policy = 'auto';
  // 测试自洽：不依赖本机 .env 的应用凭据；隔离档飞书只看各账号自己的凭据/令牌。
  config.platforms.feishu.appId = '';
  config.platforms.feishu.appSecret = '';
  config.runtime[Platform.FEISHU].configured = false;
  // 钉钉不在本文件测试范围：设为 mock，避免 onboarding 触发 dws 探测/子进程。
  config.runtime[Platform.DINGTALK].policy = 'mock';
  config.runtime[Platform.DINGTALK].mode = 'mock';
  resetCaches();
  resetFeishuOAuthStates();

  const userStore = new UserStore({ persist: false });
  setUserStore(userStore);
  resetAuthRateLimit();
  const svc = new MessageService(
    new InMemoryRepository(), connectors, new LlmService(), new OcrService(), new RateLimiter(10, 10), () => {},
  );
  server = http.createServer(createApp(svc, { corsOrigins: null }));
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;

  async function raw(path: string, token?: string, body?: unknown) {
    const res = await fetch(base + path, {
      method: body === undefined ? 'GET' : 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(token ? { Authorization: 'Bearer ' + token } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let json: any = {};
    try { json = text ? JSON.parse(text) : {}; } catch { /* HTML/空响应 */ }
    return { status: res.status, json, text };
  }
  async function call(path: string, token?: string, body?: unknown) {
    const res = await raw(path, token, body);
    return res.json.data ?? res.json;
  }
  async function register(username: string): Promise<RegisteredUser> {
    const res = await raw('/auth/register', undefined, { username, password: PASSWORD });
    assert.equal(res.status, 201, `注册 ${username} 失败：${res.text}`);
    assert.ok(res.json.data?.token, '注册应返回会话令牌');
    return { id: res.json.data.user.id, token: res.json.data.token };
  }
  ctx = {
    base,
    users: {
      alpha: await register('feishu-alpha'),
      beta: await register('feishu-beta'),
      validator: await register('feishu-validator'),
      onboard: await register('feishu-onboard'),
      peer: await register('feishu-peer'),
    },
    raw,
    call,
  };
});

after(async () => {
  stopAllFeishuAccounts();
  if (server) await new Promise<void>((resolve) => server.close(() => resolve()));
  resetCaches();
  resetFeishuOAuthStates();
  resetAuthRateLimit();
  setUserStore(undefined);
  config.feishuAuth.tokenFile = original.tokenFile;
  config.feishuAuth.redirectUri = original.redirectUri;
  config.feishuAuth.sendAs = original.sendAs;
  config.platforms.feishu.appId = original.appId;
  config.platforms.feishu.appSecret = original.appSecret;
  config.identity.feishu.policy = original.policy;
  config.memoryOnly = original.memoryOnly;
  for (const [platform, snapshot] of original.runtime) Object.assign(config.runtime[platform], snapshot);
  if (savedEnv.isolation === undefined) delete process.env.LINKHUB_ACCOUNT_ISOLATION;
  else process.env.LINKHUB_ACCOUNT_ISOLATION = savedEnv.isolation;
  if (savedEnv.dataDir === undefined) delete process.env.DATA_DIR;
  else process.env.DATA_DIR = savedEnv.dataDir;
  if (root) rmSync(root, { recursive: true, force: true, maxRetries: 7, retryDelay: 100 });
});

test('GET/POST /api/feishu/oauth/app 必须登录：未带或伪造 Bearer 一律 401', async () => {
  const { raw, users } = ctx;
  const attempts = [
    await raw('/feishu/oauth/app'),
    await raw('/feishu/oauth/app', 'not-a-real-session'),
    await raw('/feishu/oauth/app', undefined, { appId: 'cli_anon', appSecret: 'anon-secret' }),
    await raw('/feishu/oauth/app', 'not-a-real-session', { appId: 'cli_anon', appSecret: 'anon-secret' }),
  ];
  for (const res of attempts) {
    assert.equal(res.status, 401, res.text);
    assert.equal(res.json.ok, false);
  }
  // 鉴权失败不应落盘任何账号的凭据
  assert.equal(existsSync(appFile(users.alpha.id)), false);
  assert.equal(existsSync(appFile(users.beta.id)), false);
  // onboarding 同样要求登录
  assert.equal((await raw('/onboarding')).status, 401);
});

test('应用凭据按账号保存：A/B 互不可见，接口不回显 App Secret', async () => {
  const { raw, call, users } = ctx;
  const alpha = users.alpha;
  const beta = users.beta;

  const initial = await call('/feishu/oauth/app', alpha.token);
  assert.deepEqual(initial, {
    configured: false, appId: '', hasSecret: false, redirectUri: config.feishuAuth.redirectUri,
  });

  const saveA = await raw('/feishu/oauth/app', alpha.token, {
    appId: 'cli_alpha', appSecret: 'alpha-secret-value',
  });
  assert.equal(saveA.status, 200, saveA.text);
  assert.deepEqual(saveA.json.data, {
    configured: true, appId: 'cli_alpha', hasSecret: true, redirectUri: config.feishuAuth.redirectUri,
  });
  assert.doesNotMatch(saveA.text, /alpha-secret-value/, 'POST 响应不得回显 App Secret');

  const gotA = await raw('/feishu/oauth/app', alpha.token);
  assert.equal(gotA.json.data.configured, true);
  assert.equal(gotA.json.data.appId, 'cli_alpha');
  assert.equal(gotA.json.data.hasSecret, true);
  assert.doesNotMatch(gotA.text, /alpha-secret-value/, 'GET 响应不得回显 App Secret');

  // B 看不到 A 的凭据
  const gotB = await raw('/feishu/oauth/app', beta.token);
  assert.equal(gotB.json.data.configured, false);
  assert.equal(gotB.json.data.appId, '');
  assert.equal(gotB.json.data.hasSecret, false);
  assert.doesNotMatch(gotB.text, /cli_alpha|alpha-secret-value/);

  // B 保存自己的凭据；请求体里伪造 ownerId=alpha 也必须只落到 B 名下
  const saveB = await raw('/feishu/oauth/app', beta.token, {
    appId: 'cli_beta', appSecret: 'beta-secret-value', ownerId: alpha.id,
  });
  assert.equal(saveB.status, 200, saveB.text);
  assert.equal(saveB.json.data.appId, 'cli_beta');
  assert.doesNotMatch(saveB.text, /beta-secret-value/);

  const gotA2 = await call('/feishu/oauth/app', alpha.token);
  assert.deepEqual(gotA2, {
    configured: true, appId: 'cli_alpha', hasSecret: true, redirectUri: config.feishuAuth.redirectUri,
  });
  const gotB2 = await call('/feishu/oauth/app', beta.token);
  assert.deepEqual(gotB2, {
    configured: true, appId: 'cli_beta', hasSecret: true, redirectUri: config.feishuAuth.redirectUri,
  });

  // 落盘位置按账号命名空间分开，内容不串
  const fileA = JSON.parse(readFileSync(appFile(alpha.id), 'utf8')) as { appId: string; appSecret: string };
  const fileB = JSON.parse(readFileSync(appFile(beta.id), 'utf8')) as { appId: string; appSecret: string };
  assert.equal(fileA.appId, 'cli_alpha');
  assert.equal(fileA.appSecret, 'alpha-secret-value');
  assert.equal(fileB.appId, 'cli_beta');
  assert.equal(fileB.appSecret, 'beta-secret-value');
  assert.notEqual(appFile(alpha.id), appFile(beta.id));
  resetFeishuUserAuthCache();
});

test('POST /api/feishu/oauth/app 非法入参 400，且不覆盖已保存凭据', async () => {
  const { raw, call, users } = ctx;
  const target = users.validator;
  const saved = await raw('/feishu/oauth/app', target.token, {
    appId: 'cli_valid', appSecret: 'valid-secret-value',
  });
  assert.equal(saved.status, 200, saved.text);
  const before = await call('/feishu/oauth/app', target.token);
  assert.equal(before.configured, true);
  assert.equal(before.appId, 'cli_valid');

  const invalid: Array<[Record<string, unknown>, RegExp]> = [
    [{}, /App ID 和 App Secret 都要填/],
    [{ appId: 'cli_only' }, /App ID 和 App Secret 都要填/],
    [{ appSecret: 'only-secret' }, /App ID 和 App Secret 都要填/],
    [{ appId: '   ', appSecret: 'x' }, /App ID 和 App Secret 都要填/],
    [{ appId: 'x', appSecret: '   ' }, /App ID 和 App Secret 都要填/],
    [{ appId: null, appSecret: 'x' }, /App ID 和 App Secret 都要填/],
    [{ appId: 'x'.repeat(129), appSecret: 'y' }, /内容太长/],
    [{ appId: 'x', appSecret: 'y'.repeat(513) }, /内容太长/],
  ];
  for (const [body, pattern] of invalid) {
    const res = await raw('/feishu/oauth/app', target.token, body);
    assert.equal(res.status, 400, `${JSON.stringify(body)} → ${res.text}`);
    assert.equal(res.json.ok, false);
    assert.match(String(res.json.error), pattern);
    assert.doesNotMatch(res.text, /valid-secret-value/, '错误响应也不得回显已保存的 secret');
  }

  // 非法请求之后，已保存凭据保持不变
  assert.deepEqual(await call('/feishu/oauth/app', target.token), before);
  const onDisk = JSON.parse(readFileSync(appFile(target.id), 'utf8')) as { appId: string; appSecret: string };
  assert.equal(onDisk.appId, 'cli_valid');
  assert.equal(onDisk.appSecret, 'valid-secret-value');

  // 边界长度（128 / 512）允许保存，且仍不回显 secret
  const boundary = await raw('/feishu/oauth/app', target.token, {
    appId: 'a'.repeat(128), appSecret: 's'.repeat(512),
  });
  assert.equal(boundary.status, 200, boundary.text);
  assert.equal(boundary.json.data.appId, 'a'.repeat(128));
  assert.equal(boundary.json.data.hasSecret, true);
  assert.equal(boundary.json.data.appSecret, undefined);
  assert.doesNotMatch(boundary.text, /ssssssssssssssss/);
  resetFeishuUserAuthCache();
});

test('隔离 onboarding 飞书步骤三态：未配置 → 已配置未授权 → 已授权 ready（按账号隔离）', async () => {
  const { raw, call, users } = ctx;
  const target = users.onboard;
  const peer = users.peer;

  async function feishuStep(token: string) {
    const view = await call('/onboarding', token);
    const step = (view.steps as Array<Record<string, any>>).find((item) => item.id === 'feishu');
    assert.ok(step, 'onboarding 缺少飞书步骤');
    return step;
  }

  // 1) 未配置应用凭据：needs_user_auth + detail.configured=false，不给授权动作
  const first = await feishuStep(target.token);
  assert.equal(first.state, 'needs_user_auth');
  assert.equal(first.detail.configured, false);
  assert.deepEqual(first.actions, []);
  assert.equal(first.detail.identity.linked, false);
  assert.equal(first.detail.identity.state, 'unavailable');
  assert.equal(first.detail.redirectUri, config.feishuAuth.redirectUri);
  assert.match(String(first.summary), /App ID 和 App Secret/);
  assert.match(first.hints.join('\n'), /飞书管理员/);

  // 2) 已填应用凭据、尚未授权：仍 needs_user_auth，但引导去连接本人账号
  const save = await raw('/feishu/oauth/app', target.token, {
    appId: 'cli_onboard', appSecret: 'onboard-secret-value',
  });
  assert.equal(save.status, 200, save.text);
  resetFeishuUserAuthCache();
  const second = await feishuStep(target.token);
  assert.equal(second.state, 'needs_user_auth');
  assert.equal(second.detail.configured, true);
  assert.equal(second.detail.identity.linked, false);
  assert.equal(second.detail.identity.state, 'not_linked');
  assert.match(String(second.summary), /连接自己的飞书账号/);
  const connect = second.actions.find((action: any) => action.id === 'feishu-oauth');
  assert.ok(connect, '已配置未授权时应给出连接飞书本人账号的动作');
  assert.equal(connect.label, '连接飞书本人账号');
  assert.equal(connect.path, '/api/feishu/oauth/start');
  assert.equal(connect.method, 'POST');

  // 3) 写入属于该应用的 active 令牌 → ready，动作变为重新授权
  writeOwnerToken(target.id, 'cli_onboard', 'onboard-access-token');
  resetFeishuUserAuthCache();
  resetIdentityCaches();
  resetSelfUserInfoCache();
  const third = await feishuStep(target.token);
  assert.equal(third.state, 'ready');
  assert.match(String(third.summary), /飞书已连接，消息以你本人身份收发/);
  assert.equal(third.detail.configured, true);
  assert.equal(third.detail.identity.linked, true);
  assert.equal(third.detail.identity.state, 'linked');
  assert.match(String(third.detail.identity.hint), /已连接飞书本人账号/);
  const reauth = third.actions.find((action: any) => action.id === 'feishu-oauth');
  assert.ok(reauth);
  assert.equal(reauth.label, '重新授权飞书本人账号');

  // 整个 onboarding 响应不泄露应用 secret 或用户令牌
  const rawThird = await raw('/onboarding', target.token);
  assert.equal(rawThird.status, 200, rawThird.text);
  assert.doesNotMatch(rawThird.text, /onboard-secret-value|onboard-access-token|onboard-access-token-refresh/);

  // 另一个账号仍然未配置：onboarding 状态不跨账号共享
  const peerStep = await feishuStep(peer.token);
  assert.equal(peerStep.state, 'needs_user_auth');
  assert.equal(peerStep.detail.configured, false);
  assert.equal(peerStep.detail.identity.linked, false);
  // peer 的凭据文件也不存在（目标账号的保存不会写到 peer 名下）
  assert.equal(existsSync(appFile(peer.id)), false);
});
