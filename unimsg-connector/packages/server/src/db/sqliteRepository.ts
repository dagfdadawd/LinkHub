/**
 * SQLite 仓储（单机落地的默认持久化档）。
 *
 * 用 Node ≥22.5 内置的 node:sqlite（零原生编译依赖，保住 start.bat 双击即跑的体验），
 * 不引入 better-sqlite3 这类需要 node-gyp 的第三方。三张表：
 *   messages(trace_id PK, platform+external_id UNIQUE)  — 消息本体 + 幂等键
 *   traces(trace_id, seq)                               — 全链路回放日志
 *   dlq(seq AUTOINCREMENT)                              — 死信队列
 * 消息/日志/死信以 JSON 文本列整行存储，过滤列（platform/status/created_at）冗余成真列。
 *
 * 与文件快照的关系：本仓储是「单机落地」推荐档（真数据库形态，可当场查表）；
 * 文件快照（DATA_FILE=...）保留兼容存量部署；DATA_FILE=none 仍退回纯内存。
 * 选档逻辑见 config.ts 的 storage 决策与 index.ts 工厂。
 */
import { DatabaseSync } from 'node:sqlite';
import { existsSync, mkdirSync, readFileSync, renameSync } from 'node:fs';
import { dirname } from 'node:path';
import { UnifiedMessage, TraceEntry, Platform, MsgStatus } from '@unimsg/shared';
import type { DlqEntry, MessageRepository } from './repository';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS messages (
  trace_id    TEXT PRIMARY KEY,
  platform    TEXT NOT NULL,
  external_id TEXT NOT NULL,
  status      TEXT NOT NULL,
  created_at  TEXT NOT NULL,
  updated_at  TEXT NOT NULL,
  data        TEXT NOT NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_messages_external ON messages(platform, external_id);
CREATE INDEX IF NOT EXISTS idx_messages_created ON messages(created_at);
CREATE TABLE IF NOT EXISTS traces (
  trace_id TEXT NOT NULL,
  seq      INTEGER NOT NULL,
  at       TEXT NOT NULL,
  data     TEXT NOT NULL,
  PRIMARY KEY (trace_id, seq)
);
CREATE TABLE IF NOT EXISTS dlq (
  seq  INTEGER PRIMARY KEY AUTOINCREMENT,
  at   TEXT NOT NULL,
  data TEXT NOT NULL
);
`;

interface LegacySnapshot {
  version?: number;
  messages?: UnifiedMessage[];
  traces?: Array<[string, TraceEntry[]]>;
  dlq?: DlqEntry[];
}

export class SqliteRepository implements MessageRepository {
  private db: DatabaseSync;

  /** @param dbPath SQLite 数据库文件绝对路径（目录不存在会自动创建） */
  constructor(dbPath: string) {
    mkdirSync(dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    // WAL：读写不互斥，进程被强杀后由 -wal 文件自动恢复，不会留半截事务
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(SCHEMA);
  }

  save(msg: UnifiedMessage): void {
    this.db
      .prepare(
        'INSERT OR REPLACE INTO messages(trace_id, platform, external_id, status, created_at, updated_at, data) VALUES(?,?,?,?,?,?,?)',
      )
      .run(
        msg.traceId,
        msg.platform,
        msg.externalId,
        msg.status,
        msg.createdAt,
        msg.updatedAt,
        JSON.stringify(msg),
      );
  }

  get(id: string): UnifiedMessage | undefined {
    const row = this.db.prepare('SELECT data FROM messages WHERE trace_id = ?').get(id) as
      | { data: string }
      | undefined;
    return row ? (JSON.parse(row.data) as UnifiedMessage) : undefined;
  }

  findByExternal(platform: Platform, externalId: string): UnifiedMessage | undefined {
    const row = this.db
      .prepare('SELECT data FROM messages WHERE platform = ? AND external_id = ?')
      .get(platform, externalId) as { data: string } | undefined;
    return row ? (JSON.parse(row.data) as UnifiedMessage) : undefined;
  }

  list(filter?: { platform?: Platform; status?: MsgStatus }): UnifiedMessage[] {
    const where: string[] = [];
    const args: string[] = [];
    if (filter?.platform) {
      where.push('platform = ?');
      args.push(filter.platform);
    }
    if (filter?.status) {
      where.push('status = ?');
      args.push(filter.status);
    }
    const sql = `SELECT data FROM messages${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC`;
    const rows = this.db.prepare(sql).all(...args) as Array<{ data: string }>;
    return rows.map((r) => JSON.parse(r.data) as UnifiedMessage);
  }

  /**
   * 更新一条消息（列冗余字段随合并结果同步），`touchUpdatedAt === false` 时
   * 保留原 updatedAt（与内存仓储同一语义：优先级是元数据，不是消息更新）。
   */
  update(
    id: string,
    patch: Partial<UnifiedMessage>,
    opts: { touchUpdatedAt?: boolean } = {},
  ): UnifiedMessage | undefined {
    const cur = this.get(id);
    if (!cur) return undefined;
    const next: UnifiedMessage = {
      ...cur,
      ...patch,
      ...(opts.touchUpdatedAt === false ? {} : { updatedAt: new Date().toISOString() }),
    };
    this.save(next);
    return next;
  }

  updateMany(entries: Array<{ id: string; patch: Partial<UnifiedMessage> }>): number {
    const at = new Date().toISOString();
    let changed = 0;
    // 批量写包在一个事务里：N 条消息一次 fsync，避免逐条提交的 O(N) 次 IO
    this.db.exec('BEGIN IMMEDIATE');
    try {
      for (const { id, patch } of entries) {
        const cur = this.get(id);
        if (!cur) continue;
        // 显式 undefined 也要能覆盖（ownerId: undefined = 恢复成无主），与内存仓储一致
        const next: UnifiedMessage = { ...cur, ...patch, updatedAt: at };
        this.save(next);
        changed += 1;
      }
      this.db.exec('COMMIT');
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
    return changed;
  }

  appendTrace(e: TraceEntry): void {
    this.db
      .prepare(
        'INSERT INTO traces(trace_id, seq, at, data) VALUES(?, (SELECT COALESCE(MAX(seq),0)+1 FROM traces WHERE trace_id = ?), ?, ?)',
      )
      .run(e.traceId, e.traceId, e.at ?? new Date().toISOString(), JSON.stringify(e));
  }

  getLoopLog(traceId: string): TraceEntry[] {
    const rows = this.db
      .prepare('SELECT data FROM traces WHERE trace_id = ? ORDER BY seq')
      .all(traceId) as Array<{ data: string }>;
    return rows.map((r) => JSON.parse(r.data) as TraceEntry);
  }

  pushDlq(e: DlqEntry): void {
    this.db.prepare('INSERT INTO dlq(at, data) VALUES(?, ?)').run(e.at, JSON.stringify(e));
  }

  listDlq(): DlqEntry[] {
    const rows = this.db.prepare('SELECT data FROM dlq ORDER BY seq').all() as Array<{ data: string }>;
    return rows.map((r) => JSON.parse(r.data) as DlqEntry);
  }

  importIfEmpty(snapshot: LegacySnapshot): boolean {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const populated = this.db.prepare(
        'SELECT 1 FROM messages UNION ALL SELECT 1 FROM traces UNION ALL SELECT 1 FROM dlq LIMIT 1',
      ).get();
      if (populated) {
        this.db.exec('COMMIT');
        return false;
      }
      for (const message of snapshot.messages ?? []) this.save(message);
      for (const [, entries] of snapshot.traces ?? []) {
        for (const entry of entries) this.appendTrace(entry);
      }
      for (const entry of snapshot.dlq ?? []) this.pushDlq(entry);
      this.db.exec('COMMIT');
      return true;
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }
}

/**
 * 一次性迁移：把文件快照（STORAGE=file 时代的 linkhub-state.json）导入 SQLite。
 *
 * 在一个事务中检查空库并导入。成功后将快照改名为 `*.migrated`，保留备份。
 * 归属字段（ownerId）随 JSON 原样带入，切档不会让消息"换个主人"。
 */
export function importLegacySnapshot(repo: SqliteRepository, snapshotPath: string): void {
  if (!existsSync(snapshotPath)) return;
  let snap: LegacySnapshot;
  try {
    snap = JSON.parse(readFileSync(snapshotPath, 'utf8'));
    if (snap?.version !== 1 || !Array.isArray(snap.messages)) return;
    if (snap.messages.length === 0 && !snap.traces?.length && !snap.dlq?.length) return;
    if (!repo.importIfEmpty(snap)) {
      console.warn('[repo] SQLite 已有数据，已保留旧快照供人工核对');
      return;
    }
  } catch (e) {
    console.warn(`[repo] 旧快照迁移失败，已保留原文件：${e instanceof Error ? e.message : String(e)}`);
    return;
  }

  try {
    renameSync(snapshotPath, `${snapshotPath}.migrated`);
  } catch (e) {
    console.warn(`[repo] 已迁移至 SQLite，旧快照改名失败：${e instanceof Error ? e.message : String(e)}`);
    return;
  }
  const traceCount = (snap.traces ?? []).reduce((count, [, entries]) => count + entries.length, 0);
  console.log(
    `[repo] 已从文件快照迁移到 SQLite：${snap.messages.length} 条消息 · ${traceCount} 条闭环日志 · ${(snap.dlq ?? []).length} 条死信（快照改名 .migrated 保留备份）`,
  );
}
