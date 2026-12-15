import { randomBytes, randomUUID } from 'node:crypto';
import { Platform, PRACTICE_DIRECTORY, practiceConversation, practiceDirectoryEntry } from '@unimsg/shared';
import type { PracticeContact, UnifiedMessage, OutboundAttachment } from '@unimsg/shared';
import { InMemoryRepository } from '../db/repository';
import { connectors } from '../connectors/registry';
import { OcrService } from './ocr';
import { LlmService } from './llm';
import { RateLimiter } from './rateLimiter';
import { MessageService } from './message';
import { practiceMessages } from './practice';
import { messagesRouter } from '../routes/messages';

export const ROOM_LIFETIME = 30 * 60_000;
export const INVITE_LIFETIME = 10 * 60_000;
export const makeAccess = () => randomBytes(32).toString('base64url');
export const MAX_FILE = 64 * 1024;

export class VisitorRoom {
  readonly id = randomUUID();
  readonly created = Date.now();
  readonly api;
  private readonly service: MessageService;
  private changes = new Map<string, number>();
  private files = new Map<string, { bytes: Buffer; name: string; chat: string }>();
  private receivedFiles = new Map<string, string[]>();
  private totalBytes = 0;
  private mutations = 0;
  private version = 0;
  private lastUsed = this.created;
  invite?: { key: string; member: string; contact: PracticeContact; expires: number };
  constructor() {
    this.service = new MessageService(new InMemoryRepository(''), connectors,
      new LlmService({ mode: 'mock' }), new OcrService(), new RateLimiter(0, 100),
      event => {
        const msg = event.data as UnifiedMessage | undefined;
        if (msg?.traceId) this.changes.set(msg.traceId, ++this.version);
      });
    this.service.setDefaultOwner(this.id);
    this.api = messagesRouter(this.service);
  }
  async seed() {
    for (const msg of practiceMessages(this.id)) {
      const contact = practiceDirectoryEntry(msg.platform)!;
      msg.traceId = 'case-' + msg.platform;
      msg.conversation = practiceConversation(contact);
      await this.service.ingestUnified(msg.platform, msg, this.id);
    }
  }
  expired(now = Date.now()) {
    return now - this.lastUsed > ROOM_LIFETIME || now - this.created > 2 * 60 * 60_000;
  }
  touch() { this.lastUsed = Date.now(); }
  allowWrite(bytes: number) {
    if (this.mutations >= 320 || this.totalBytes + bytes > 1024 * 1024) return false;
    this.totalBytes += bytes;
    this.mutations++;
    this.touch();
    return true;
  }
  updates(after: number) {
    const data = this.service.list().filter(row => (this.changes.get(row.traceId) ?? 0) > after);
    return { version: this.version, data };
  }
  async receive(contact: PracticeContact, member: string, text: string, requestId: string) {
    const body = typeof text === 'string' ? text.trim() : '';
    if (!contact.members.includes(member) || !body || body.length > 500 ||
        typeof requestId !== 'string' || !/^[a-z0-9-]{12,64}$/i.test(requestId)) return null;
    const sample = practiceMessages(this.id).find(m => m.platform === contact.platform)!;
    const now = new Date().toISOString();
    const msg: UnifiedMessage = { ...sample, traceId: randomUUID(),
      externalId: sample.externalId + ':' + contact.key + ':' + requestId, type: 'text', body,
      conversation: practiceConversation(contact),
      sender: { id: 'example-' + contact.key + '-' + contact.members.indexOf(member), name: member },
      createdAt: now, updatedAt: now };
    const result = await this.service.ingestUnified(msg.platform, msg, this.id);
    return { traceId: result.message.traceId, ids: [result.message.traceId], duplicate: result.duplicate };
  }
  /** 临时附件单独保存。只有受邀会话能读该会话中发出的文件，且限制为 UTF-8 测试文本。 */
  rememberFiles(msg: UnifiedMessage, attachments: OutboundAttachment[], isReply: boolean) {
    if (!attachments.length || !msg.conversation) return;
    // 202 返回时本次回复尚未进入 replies。0 留给主动发出的第一条正文。
    const entry = msg.traceId + ':' + (isReply ? (msg.replies?.length ?? 0) + 1 : 0);
    this.receivedFiles.set(entry, attachments.map(a => {
      const key = randomUUID();
      this.files.set(key, { name: a.name, bytes: Buffer.from(a.contentBase64, 'base64'), chat: msg.conversation!.id });
      return key;
    }));
    this.version++;
  }
  file(contact: PracticeContact, key: string) {
    const f = this.files.get(key);
    return f && f.chat === practiceConversation(contact).id ? f : undefined;
  }
  /** 明确投影视图，不能向另一端返回其他会话、待办、草稿、AI 结果或身份凭据。 */
  peerView(contact: PracticeContact, member: string, after: number) {
    const chat = practiceConversation(contact).id;
    const lines: Array<{ who: string; at: string; body: string; fromHost: boolean;
      files: { name: string; id: string }[] }> = [];
    const add = (m: UnifiedMessage, n: number, who: string, at: string, body: string, fromHost: boolean) => {
      const keys = this.receivedFiles.get(m.traceId + ':' + n) || [];
      lines.push({ who, at, body, fromHost, files: keys.map(id => ({ id, name: this.files.get(id)!.name })) });
    };
    if (after === this.version) return { version: this.version };
    for (const m of this.service.list()) {
      if (m.conversation?.id !== chat) continue;
      const sentByHost = m.direction === 'out';
      if (!sentByHost || m.status === 'sent' || m.status === 'synced') {
        add(m, 0, sentByHost ? '工作台' : m.sender.name, m.createdAt, m.body, sentByHost);
      }
      m.replies?.forEach((reply, index) => {
        if (reply.failed || (index + 1 === m.replies?.length && !['sent','synced'].includes(m.status))) return;
        add(m, index + 1, '工作台', reply.at, reply.text, true);
      });
    }
    lines.sort((a,b) => Date.parse(a.at) - Date.parse(b.at));
    return { version: this.version, member, title: contact.title, kind: contact.kind, label: contact.label, lines };
  }
}

export function visitorTarget(platform: Platform, id: string) {
  return PRACTICE_DIRECTORY.find(c => c.platform === platform && practiceConversation(c).id === id);
}
