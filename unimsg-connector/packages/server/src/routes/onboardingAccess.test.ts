/** 用临时账号和隔离目录走真实 HTTP；只有 version 本地夹具，不登录或调用外部平台。 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import type { AddressInfo } from 'node:net';
import type { OnboardingView } from '../services/onboarding';

test('新账号引导：机主、普通成员和两位独立账号看到的权限与实际操作一致', async (t) => {
  const root = mkdtempSync(join(tmpdir(), 'linkhub-onboarding-access-'));
  const cli = join(root, 'version-only.mjs');
  const options = {
    LINKHUB_SKIP_ENV_FILE: 'true', LINKHUB_ACCOUNT_ISOLATION: 'false', DATA_DIR: root,
    AUTH_REQUIRE_LOGIN: 'true', AUTH_REGISTRATION: 'open', AUTH_SIGNUP_CODE: '',
    DWS_BIN: '"' + process.execPath + '" "' + cli + '"', DINGTALK_MODE: 'mock',
    FEISHU_MODE: 'mock', MAIL_ENABLED: 'true', WECHAT_MODE: 'mock',
    MAIL_STATE_FILE: join(root, 'watermarks.json'), MAIL_POLL_SECONDS: '900',
  };
  const oldEnv = new Map(Object.keys(options).map(k => [k, process.env[k]]));
  Object.assign(process.env, options);
  const { createApp } = await import('../app');
  const { config } = await import('../config');
  const { MessageService } = await import('../services/message');
  const { InMemoryRepository } = await import('../db/repository');
  const { LlmService } = await import('../services/llm');
  const { OcrService } = await import('../services/ocr');
  const { RateLimiter } = await import('../services/rateLimiter');
  const { connectors } = await import('../connectors/registry');
  const { UserStore } = await import('../services/users');
  const { setUserStore, resetAuthRateLimit } = await import('./auth');
  const { disposeDingtalkAccounts } = await import('../connectors/dingtalkPersonal');
  const saved = { memoryOnly: config.memoryOnly, policy: config.runtime.dingtalk.policy };
  config.memoryOnly = false;
  t.after(() => {
    disposeDingtalkAccounts();
    setUserStore(undefined);
    resetAuthRateLimit();
    config.memoryOnly = saved.memoryOnly;
    config.runtime.dingtalk.policy = saved.policy;
    for (const [key, old] of oldEnv) {
      if (old === undefined) delete process.env[key]; else process.env[key] = old;
    }
    if (dirname(resolve(root)) === resolve(tmpdir()) && basename(root).startsWith('linkhub-onboarding-access-')) {
      rmSync(root, { recursive: true, force: true, maxRetries: 6, retryDelay: 100 });
    }
  });

  for (const isolated of [false, true]) {
    process.env.LINKHUB_ACCOUNT_ISOLATION = String(isolated);
    config.runtime.dingtalk.policy = isolated ? 'auto' : 'mock';
    resetAuthRateLimit();
    setUserStore(new UserStore({ persist: false }));
    const svc = new MessageService(new InMemoryRepository(), connectors, new LlmService({ mode: 'mock' }),
      new OcrService(), new RateLimiter(0, 1), () => {});
    const server = createServer(createApp(svc, { corsOrigins: null }));
    await new Promise<void>(done => server.listen(0, '127.0.0.1', done));
    const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api';
    const register = async (username: string) => {
      const resp = await fetch(base + '/auth/register', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username, password: 'only-for-test-123' }),
      });
      assert.equal(resp.status, 201);
      return (await resp.json()).data as { token: string; user: { id: string } };
    };
    const read = async (token: string) => {
      const resp = await fetch(base + '/onboarding', { headers: { Authorization: 'Bearer ' + token } });
      assert.equal(resp.status, 200);
      assert.equal(resp.headers.get('cache-control'), 'no-store');
      return (await resp.json() as OnboardingView).data;
    };
    try {
      const a = await register('first-account');
      const b = await register('second-account');
      if (!isolated) {
        const machine = await read(a.token);
        assert.ok(machine.steps.find(s => s.id === 'mail')?.actions.some(action => action.id === 'mail-add-account'));
        const member = await read(b.token);
        assert.equal(member.steps.length, 4);
        for (const step of member.steps) {
          assert.equal(step.actions.length, 0);
          assert.deepEqual(step.detail, { readOnly: true });
          assert.match(step.hints.join(' '), /切换到主人账号/);
        }
        const denied = await fetch(base + '/feishu/oauth/start', { method: 'POST', headers: { Authorization: 'Bearer ' + b.token } });
        assert.equal(denied.status, 403);
        svc.setDefaultOwner(b.user.id);
        assert.ok((await read(a.token)).steps.every(s => s.detail.readOnly));
        assert.ok((await read(b.token)).steps.some(s => s.actions.length));
        continue;
      }
      for (const user of [a, b]) {
        const before = await read(user.token);
        assert.deepEqual(before.steps.map(s => s.id), ['mail', 'dingtalk', 'feishu']);
        assert.deepEqual(before.overall, { ready: 0, total: 3, needsAction: 3 });
        assert.equal(before.dws.available, false);
        const step = before.steps[1];
        assert.equal(step.state, 'needs_admin');
        assert.deepEqual(step.actions, []);
        assert.match(step.hints.join(' '), /部署管理员.*CLI.*刷新状态.*邮箱/);
        assert.doesNotMatch(JSON.stringify(before), /open-dev|fetch:dws|doctor|\bversion-only\.mjs|dws-install|dingtalk-login|DINGTALK_CLIENT/);
      }
      writeFileSync(cli, [
        "import {appendFileSync} from 'node:fs';",
        "if(process.argv[2]!=='version') process.exit(1);",
        "appendFileSync(new URL('./versions.log',import.meta.url),'1');",
        "console.log('Version: v1.0.68');",
      ].join('\n'));
      const refreshed = await Promise.all([a, b, a, b].map(user => read(user.token)));
      assert.equal(readFileSync(join(root, 'versions.log'), 'utf8'), '11', '同人并发探测合并，不能借用另一个账号的结果');
      for (const after of refreshed) {
        assert.equal(after.dws.available, true, '修好工具后刷新，不应等待失败缓存自然过期');
        const step = after.steps[1];
        assert.equal(step.state, 'needs_user_auth');
        assert.equal(step.actions.length, 1);
        assert.equal(step.actions[0].id, 'dingtalk-login');
        assert.deepEqual(step.actions[0].payload, { mode: 'device' });
        assert.match(step.hints.join(' '), /设备码.*授权.*刷新状态/);
      }
      config.runtime.dingtalk.policy = 'mock';
      const disabled = await read(a.token);
      assert.equal(disabled.dws.available, false);
      assert.equal(disabled.steps[1].state, 'needs_admin');
      assert.deepEqual(disabled.steps[1].actions, []);

      // 同一邮箱 key 出现在不同 LinkHub 身份下：一个有基线，另一个轮询失败。
      // 只注入合成的 IMAP 结果，没有登录、发送、抓取正文或访问本机真实配置。
      const { isolatedMailInput, isolatedMailStore, usableIsolatedMail } = await import('../services/isolatedMailAccounts');
      const { startMailPoller, stopMailPoller, saveWatermarkState, loadWatermarkState } = await import('../stream/mailPoller');
      const { ownerNamespace } = await import('../services/platformAccountIsolation');
      const link = (id: string, provider: string, address: string, authCode: string) => {
        const store = isolatedMailStore(id);
        const entry = store.addOrUpdate(isolatedMailInput({ provider, address, authCode })).account;
        store.markVerified(entry.key);
        return entry.key;
      };
      const key = link(a.user.id, 'qq', 'fixture-owner@qq.com', 'offline-first');
      assert.equal(key, link(b.user.id, 'qq', 'fixture-owner@qq.com', 'offline-second'));
      const other = link(a.user.id, '163', 'fixture-other@163.com', 'offline-extra');
      const list = () => [a,b].flatMap(({ user }) =>
        usableIsolatedMail(user.id).map(account => ({ account, ownerId: user.id })));
      const state = async (token: string) => {
        const step = (await read(token)).steps[0]!;
        assert.doesNotMatch(JSON.stringify(step), /offline-|fixture-owner|fixture-other|raw-failure|#INBOX|authCode|uidvalidity/);
        const rows = step.detail.accounts as Array<{ key: string; canSend: boolean; canReceive: boolean; receiveState: string }>;
        return { step, row: (id: string) => rows.find(r => r.key === id) };
      };
      const oldMark = ownerNamespace(b.user.id) + '/' + key + '#INBOX';
      saveWatermarkState(options.MAIL_STATE_FILE, new Map([[oldMark, { uid: 6 }]]));
      let fail = true;
      let release!: () => void;
      const gate = new Promise<void>(resolve => { release = resolve; });
      let firstPoll = false;
      const poller = startMailPoller(svc, list, async (account, since, _limit, folder) => {
        await gate;
        assert.equal(folder, 'INBOX');
        if (account.authCode === 'offline-second' && fail) {
          assert.equal(since, 6);
          firstPoll = true;
          throw new Error('raw-failure');
        }
        return { mails: [], maxUid: account.key === other ? 12 : 0, greeting: 'fixture',
          ...(account.key === other && fail ? { failedUids: [12] } : {}) };
      });
      assert.ok(poller);
      try {
        const prior = await state(b.token);
        assert.equal(prior.row(key)?.canSend, true);
        assert.equal(prior.row(key)?.receiveState, 'pending', '旧水位不能替代本次检查');
        assert.equal(prior.row(key)?.canReceive, false);
        assert.equal(prior.row(other), undefined);
        release();
        for (let i = 0; i < 20 && !firstPoll; i++) await new Promise<void>(done => setImmediate(done));
        assert.ok(firstPoll, '应使用原水位检查第二个账号');
        await new Promise<void>(done => setImmediate(done));
        const first = await state(a.token);
        assert.equal(first.row(key)?.canReceive, true, '空收件箱 UID=0 也是有效基线');
        assert.equal(first.row(other)?.receiveState, 'failed');
        assert.notEqual(first.step.state, 'ready');
        assert.equal((await state(b.token)).row(key)?.receiveState, 'failed');
        assert.equal(loadWatermarkState(options.MAIL_STATE_FILE).watermarks.size, 3);
        fail = false;
        await poller.pollNow();
        assert.equal((await state(b.token)).step.state, 'ready');
        assert.equal((await state(a.token)).step.state, 'ready');
        link(a.user.id, 'qq', 'fixture-owner@qq.com', 'offline-rotated');
        assert.equal((await state(a.token)).row(key)?.receiveState, 'pending');
        assert.equal((await state(b.token)).row(key)?.receiveState, 'ready');
        isolatedMailStore(a.user.id).remove(key);
        assert.equal((await state(a.token)).row(key), undefined);
        assert.equal((await state(b.token)).row(key)?.canReceive, true);
      } finally {
        release();
        stopMailPoller();
      }
      assert.equal((await state(b.token)).row(key)?.receiveState, 'disabled');
    } finally {
      await new Promise<void>(done => server.close(() => done()));
    }
  }
});
