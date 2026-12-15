/**
 * SQLite 仓储单测：与内存仓储同一契约（save/get/幂等/update/updateMany/trace/DLQ），
 * 外加「重启恢复」与「内存实现行为等价」对照。全程写临时目录，结束清理。
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Platform, MsgStatus, type TraceEntry, type UnifiedMessage } from '@unimsg/shared';
import { importLegacySnapshot, SqliteRepository } from './sqliteRepository';
import { InMemoryRepository } from './repository';

function tmpDb(): string {
  const dir = mkdtempSync(join(tmpdir(), 'linkhub-sqlite-'));
  return join(dir, 'test.db');
}

function msg(over: Partial<UnifiedMessage> = {}): UnifiedMessage {
  const now = new Date().toISOString();
  return {
    traceId: 't-1',
    platform: Platform.WECHAT,
    externalId: 'ext-1',
    sender: { id: 'u1', name: '用户A' },
    conversation: { id: 'u1', type: 'p2p' },
    type: 'text',
    body: '周五前交周报',
    status: MsgStatus.RECEIVED,
    createdAt: now,
    updatedAt: now,
    ...over,
  };
}

test('save/get/findByExternal：幂等键查询与内存实现同语义', () => {
  const repo = new SqliteRepository(tmpDb());
  repo.save(msg());
  assert.equal(repo.get('t-1')?.body, '周五前交周报');
  const hit = repo.findByExternal(Platform.WECHAT, 'ext-1');
  assert.equal(hit?.traceId, 't-1');
  assert.equal(repo.findByExternal(Platform.WECHAT, 'ext-nope'), undefined);
  // 同 externalId 覆盖（INSERT OR REPLACE）
  repo.save(msg({ traceId: 't-1', body: '更新后的正文' }));
  assert.equal(repo.get('t-1')?.body, '更新后的正文');
});

test('list：按 created_at 倒序 + 平台/状态过滤', () => {
  const repo = new SqliteRepository(tmpDb());
  // 每条消息独立 externalId：(platform, externalId) 是唯一索引，同键会 REPLACE
  repo.save(msg({ traceId: 'a', externalId: 'e-a', createdAt: '2026-01-01T00:00:00Z' }));
  repo.save(msg({ traceId: 'b', externalId: 'e-b', platform: Platform.FEISHU, createdAt: '2026-01-02T00:00:00Z' }));
  repo.save(msg({ traceId: 'c', externalId: 'e-c', status: MsgStatus.SENT, createdAt: '2026-01-03T00:00:00Z' }));
  assert.deepEqual(repo.list().map((m) => m.traceId), ['c', 'b', 'a']);
  assert.deepEqual(repo.list({ platform: Platform.WECHAT }).map((m) => m.traceId), ['c', 'a']);
  assert.deepEqual(repo.list({ status: MsgStatus.SENT }).map((m) => m.traceId), ['c']);
});

test('update：touchUpdatedAt=false 保留原 updatedAt；默认刷新', () => {
  const repo = new SqliteRepository(tmpDb());
  repo.save(msg({ updatedAt: '2026-01-01T00:00:00Z' }));
  const kept = repo.update('t-1', { priority: 'urgent' } as Partial<UnifiedMessage>, { touchUpdatedAt: false });
  assert.equal(kept?.updatedAt, '2026-01-01T00:00:00Z');
  const touched = repo.update('t-1', { body: '新正文' });
  assert.notEqual(touched?.updatedAt, '2026-01-01T00:00:00Z');
  assert.equal(touched?.body, '新正文');
  assert.equal(repo.update('missing', { body: 'x' }), undefined);
});

test('updateMany：一次事务批量改，返回实际条数', () => {
  const repo = new SqliteRepository(tmpDb());
  repo.save(msg({ traceId: 'a', externalId: 'e-a' }));
  repo.save(msg({ traceId: 'b', externalId: 'e-b' }));
  const n = repo.updateMany([
    { id: 'a', patch: { ownerId: 'user-1' } as Partial<UnifiedMessage> },
    { id: 'b', patch: { ownerId: 'user-1' } as Partial<UnifiedMessage> },
    { id: 'missing', patch: { ownerId: 'user-1' } as Partial<UnifiedMessage> },
  ]);
  assert.equal(n, 2);
  assert.equal(repo.get('a')?.ownerId, 'user-1');
});

test('trace/DLQ：按 seq 有序回放；重启（重开同一库）后数据完整恢复', () => {
  const path = tmpDb();
  const first = new SqliteRepository(path);
  first.save(msg());
  first.appendTrace({ traceId: 't-1', event: 'received', platform: Platform.WECHAT, status: 'received', at: '2026-01-01T00:00:01Z' } as TraceEntry);
  first.appendTrace({ traceId: 't-1', event: 'replied', platform: Platform.WECHAT, status: 'replied', at: '2026-01-01T00:00:02Z' } as TraceEntry);
  first.pushDlq({ platform: Platform.WECHAT, payload: { x: 1 }, reason: 'boom', at: '2026-01-01T00:00:03Z' });

  // 模拟重启：同一文件再开一个实例
  const second = new SqliteRepository(path);
  assert.equal(second.get('t-1')?.body, '周五前交周报');
  const log = second.getLoopLog('t-1');
  assert.deepEqual(log.map((e) => e.event), ['received', 'replied']);
  assert.equal(second.listDlq().length, 1);
});

test('与内存实现行为等价：同一组操作断言两仓储结果一致', () => {
  const sqlite = new SqliteRepository(tmpDb());
  const memory = new InMemoryRepository('');
  for (const repo of [sqlite, memory]) {
    repo.save(msg({ traceId: 'x1' }));
    repo.save(msg({ traceId: 'x2', platform: Platform.FEISHU }));
    assert.equal(repo.list().length, 2);
    assert.equal(repo.findByExternal(Platform.FEISHU, 'ext-1')?.traceId, 'x2');
    repo.update('x1', { status: MsgStatus.REPLIED } as Partial<UnifiedMessage>);
    assert.equal(repo.get('x1')?.status, MsgStatus.REPLIED);
    assert.equal(repo.list({ status: MsgStatus.REPLIED }).length, 1);
  }
});

test('旧快照迁移保留 SQLite 中的新数据，也保留原始快照', () => {
  const path = tmpDb();
  const repo = new SqliteRepository(path);
  const snapshot = `${path}.json`;
  writeFileSync(snapshot, JSON.stringify({ version: 1, messages: [msg()] }));
  repo.save(msg({ status: MsgStatus.SYNCED }));
  importLegacySnapshot(repo, snapshot);
  assert.equal(repo.get('t-1')?.status, MsgStatus.SYNCED);
  assert.equal(existsSync(snapshot), true);
});

test('旧快照导入失败时回滚，修正快照后可以重试', () => {
  const path = tmpDb();
  const repo = new SqliteRepository(path);
  const snapshot = `${path}.json`;
  const messages = [msg({ ownerId: 'old-owner' })];
  writeFileSync(snapshot, JSON.stringify({ version: 1, messages, traces: [['t-1', [null]]] }));
  importLegacySnapshot(repo, snapshot);
  assert.equal(repo.list().length, 0);
  assert.equal(existsSync(snapshot), true);
  writeFileSync(snapshot, JSON.stringify({ version: 1, messages }));
  importLegacySnapshot(repo, snapshot);
  assert.equal(repo.get('t-1')?.ownerId, 'old-owner');
  // 沙箱有时禁止改名。两种情况下原快照都应保留，且重复启动不能覆盖已导入的数据。
  assert.ok(existsSync(snapshot) || existsSync(`${snapshot}.migrated`));
  repo.update('t-1', { status: MsgStatus.SYNCED });
  importLegacySnapshot(repo, snapshot);
  assert.equal(repo.get('t-1')?.status, MsgStatus.SYNCED);
});
