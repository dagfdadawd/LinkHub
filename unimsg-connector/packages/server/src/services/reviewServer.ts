import { readFileSync } from 'node:fs';
import type { RequestHandler } from 'express';
import { Platform } from '@unimsg/shared';
import { config, modeOf } from '../config';
import type { UserStore } from './users';

/** 独立评审容器使用新数据卷，无真实平台、云模型、付费动作或本机桌面访问。 */
export function prepareReviewer(store: UserStore, passwordFile = '/run/secrets/review_password') {
  if (config.authRequireLoginMode !== 'on' || config.authRegistrationMode !== 'closed'
    || config.storage !== 'sqlite' || config.llm.mode === 'real' || config.mail.accounts.length
    || Object.values(Platform).some(p => modeOf(p) !== 'mock')) {
    throw new Error('评审实例要求独立 SQLite 目录、关闭注册、开启登录、全部平台模拟且不加载外部账号与模型。');
  }
  if (store.loadFailure) throw new Error('评审账号库读取失败。');
  const password = readFileSync(passwordFile, 'utf8').trim();
  if (!/^[a-zA-Z0-9_-]{16,96}$/.test(password)) throw new Error('请先用评审启动脚本生成独立密码。');
  if (store.count()) {
    if (store.count() !== 1 || store.list()[0]?.username !== 'reviewer') throw new Error('评审实例不能使用原有私人数据卷。');
    if (!store.matchesReviewerPassword(password))
      throw new Error('口令文件与评审卷不匹配。请恢复该卷原有的口令文件，或另设项目名启用新评审卷。原数据未改动。');
    return;
  }
  store.register({ username: 'reviewer', displayName: '评审体验', password });
}

/** 只开放浏览、消息处理、测试、看板与退出登录。禁止修改连接和账号配置。 */
export const restrictReview: RequestHandler = (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  const path = req.path.toLowerCase();
  const reading = req.method === 'GET' || req.method === 'HEAD';
  if (/^\/messages(?:\/|$)/.test(path) ||
      /^(\/auth\/(?:status|login|logout|me)|\/health)$/.test(path) ||
      (reading && /^\/(accounts|contacts|capabilities|onboarding|auto-rules|app-config|stats\/overview|doctor\/summary|mail\/accounts)$/.test(path))) {
    next();
    return;
  }
  res.status(403).json({ ok: false, error: '评审实例已关闭平台授权、外部连接、注册及全局配置修改。' });
};
