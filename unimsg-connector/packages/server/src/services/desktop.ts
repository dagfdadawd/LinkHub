import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { MsgStatus, Platform, type DesktopAction, type DesktopRequest, type DesktopResult, type UnifiedMessage } from '@unimsg/shared';
import { monorepoRoot } from '../config';
import { inferType } from '../connectors/base';
import type { MessageService, Viewer } from './message';

export const clients = [Platform.WECHAT, Platform.FEISHU, Platform.DINGTALK];
type NativeInput = { action: DesktopAction | 'status'; platform?: Platform; target?: string; text?: string };
type NativeResult = { ok: boolean; text?: string; message?: string; running?: Platform[] };
export type DesktopRunner = (request: NativeInput) => Promise<NativeResult>;
const script = join(monorepoRoot, 'scripts', 'desktop-assist.ps1');
const runnerPath = join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const windows = () => process.platform === 'win32' && existsSync(runnerPath) && existsSync(script)
  && process.env.LINKHUB_DESKTOP_ASSIST !== 'off';

/** 参数经 stdin 传输。操作只有固定的五类，不拼接命令，也不从网页接收文件路径。 */
export const runLocalClient: DesktopRunner = async input => {
  if (!windows()) throw new Error('请使用本机 Windows 版 LinkHub，并在同一台电脑登录客户端。');
  return new Promise<NativeResult>((resolve, reject) => {
    const child = spawn(runnerPath, ['-NoLogo', '-NoProfile', '-NonInteractive', '-STA', '-ExecutionPolicy', 'RemoteSigned', '-File', script],
      { shell: false, windowsHide: true, stdio: 'pipe', timeout: 98_000 });
    const failure = () => reject(new Error('桌面助手未能运行，请在本机检查 Windows PowerShell 与桌面交互权限。'));
    let response = '';
    child.on('error', failure);
    child.stdin.on('error', failure);
    child.stderr.resume();
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (s: string) => {
      response += s;
      if (response.length > 100_000) child.kill();
    });
    child.on('close', code => {
      if (code !== 0) return failure();
      try { resolve(JSON.parse(response.trim())); } catch { failure(); }
    });
    child.stdin.end(Buffer.from(JSON.stringify(input), 'utf8').toString('base64') + '\n');
  });
};

interface Pending {
  action: 'capture' | 'paste';
  user: string;
  platform: Platform;
  target: string;
  kind: 'group' | 'p2p';
  text: string;
  traceId?: string;
  expires: number;
}
const digest = (...values: string[]) => createHash('sha256').update(JSON.stringify(values)).digest('hex').slice(0, 32);
function label(value: unknown, name: string) {
  if (typeof value !== 'string' || !value.trim() || value.length > 96 || /[\x00-\x1f\x7f]/u.test(value)) {
    throw new Error('请确认' + name + '是单行文字，长度为 1 至 96 个字符。');
  }
  return value.trim();
}

export class DesktopAssistant {
  private busy = false;
  private pending = new Map<string, Pending>();
  constructor(private readonly svc: MessageService, private readonly native: DesktopRunner = runLocalClient) {}

  private issue(data: Pending): string {
    const key = randomUUID();
    for (const [id, value] of this.pending) if (value.user === data.user) this.pending.delete(id);
    this.pending.set(key, data);
    const timer = setTimeout(() => this.pending.delete(key), 5 * 60_000);
    timer.unref();
    return key;
  }

  async act(req: DesktopRequest, viewer?: Viewer): Promise<DesktopResult> {
    const user = viewer?.userId || '';
    const action = req?.action;
    if (action === 'status' && this.native === runLocalClient && !windows()) return {
      supported: false, running: [], message: '此功能只在本机 Windows 服务上可用。线上服务不会调用你的桌面。',
    };
    if (action === 'confirm' || action === 'accept' || action === 'discard') {
      const key = typeof req.ticket === 'string' ? req.ticket : '';
      const pending = this.pending.get(key);
      if (!pending || pending.user !== user || pending.expires < Date.now()) throw new Error('本次预览已失效，请重新选择。');
      if (action === 'discard') { this.pending.delete(key); return {}; }
      if ((pending.action === 'paste') !== (action === 'confirm')) throw new Error('需要按当前桌面步骤确认。');
      const { traceId, platform, target, kind, text } = pending;
      const outbound = action === 'confirm';
      const sender = outbound ? '我' : kind === 'group' ? label(req.sender, '群消息发件人') : target;
      this.pending.delete(key);
      if (traceId && outbound) {
        const record = this.svc.desktopStep(traceId, viewer, text);
        return { traceId: record.traceId };
      }
      const date = new Date().toISOString();
      const msg: UnifiedMessage = {
        traceId: randomUUID(), platform, body: text,
        externalId: 'desktop:' + digest(user, platform, target, kind, sender, text, key),
        desktop: outbound ? { source: 'confirmed', confirmedAt: date } : { source: 'selection' },
        sender: { id: 'desktop:' + digest(user, sender), name: sender },
        conversation: { id: 'desktop:' + digest(user, platform, kind, target), type: kind, title: target },
        direction: outbound ? 'out' : 'in',
        status: outbound ? MsgStatus.REPLIED : MsgStatus.RECEIVED,
        type: outbound ? 'text' : inferType(text),
        createdAt: date, updatedAt: date,
      };
      const result = await this.svc.ingestUnified(platform, msg, viewer?.userId);
      return { traceId: result.message.traceId, duplicate: result.duplicate };
    }
    if (this.busy) throw new Error('桌面助手正在等待确认，请先完成或取消上一次操作。');
    if (action === 'status') {
      const found = await this.native({ action });
      if (!found.ok) throw new Error('未能检测桌面客户端。');
      return { supported: true, running: (found.running ?? []).filter(p => clients.includes(p)) };
    }
    if (!['capture', 'paste', 'name', 'search'].includes(action) || !req.platform || !clients.includes(req.platform)) {
      throw new Error('请选择桌面客户端和操作。');
    }
    const platform = req.platform;
    const target = action === 'name' ? '' : label(req.target, '会话名称');
    const kind = req.kind === 'group' ? 'group' : 'p2p';
    const text = action === 'paste' && typeof req.text === 'string' ? req.text.trim() : '';
    if (action === 'paste' && (!text || text.length > 4000 || text.includes('\x00'))) throw new Error('请输入 1 至 4000 个字符的草稿。');
    const traceId = typeof req.traceId === 'string' && action === 'paste' ? req.traceId : undefined;
    if (traceId) {
      const original = this.svc.get(traceId, viewer);
      if (!original?.desktop || original.platform !== platform || original.conversation?.title !== target
        || original.conversation.type !== kind) throw new Error('回复对象与原桌面会话不一致。');
    }
    this.busy = true;
    try {
      const result = await this.native({ action, platform, target, text });
      if (!result.ok) throw new Error(result.message || '本次操作已取消。');
      if (action === 'search') return { message: '已执行粘贴，请在客户端选择正确的联系人或群。' };
      if (action === 'name') return { target: label(result.text, '所选名称') };
      const content = action === 'capture' ? result.text?.trim() : text;
      if (!content || content.length > 8000) throw new Error('请选择 1 到 8000 个字符的可复制正文。');
      const ticket = this.issue({ action, user, platform, target, text: content, kind, traceId, expires: Date.now() + 300000 });
      if (action === 'paste' && traceId) this.svc.desktopStep(traceId, viewer);
      return { ticket, preview: content, target };
    } finally {
      this.busy = false;
    }
  }
}
