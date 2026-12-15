import { createHash } from 'node:crypto';
import { PRACTICE_CASE, type UnifiedMessage } from '@unimsg/shared';
import { dingtalkConnector } from '../connectors/dingtalk';
import { feishuConnector } from '../connectors/feishu';

/** 两条彼此相关的样例按当前账号隔离。原始事件走各自连接器，投递固定走本地模拟。 */
export function practiceMessages(ownerId?: string): UnifiedMessage[] {
  const key = createHash('sha256').update(ownerId || 'local').digest('hex').slice(0, 24);
  const ding = dingtalkConnector.receive({
    msgtype: 'text', text: { content: PRACTICE_CASE[0].body },
    senderId: 'demo_coordinator', senderNick: '周宁', msgId: 'schedule01', conversationType: '2',
    conversationTitle: '赛务协调群', conversationId: 'demo_schedule',
  });
  const feishu = feishuConnector.receive({
    event: { sender: { sender_id: { user_id: 'demo_teacher' } }, message: {
      message_id: 'request01', message_type: 'text', chat_id: 'demo_direct', chat_type: 'p2p',
      content: JSON.stringify({ text: PRACTICE_CASE[1].body }),
    } },
  });
  const now = Date.now();
  return [ding, feishu].map((msg, index) => {
    const platform = msg.platform;
    const time = new Date(now - (1 - index) * 60000).toISOString();
    return { ...msg, practice: true, receivedMode: 'mock', receivedAs: undefined,
      externalId: 'practice:' + key + ':' + platform,
      conversation: { id: 'practice:' + key + ':' + platform, type: index === 1 ? 'p2p' : 'group',
        title: PRACTICE_CASE[index].title },
      sender: { id: 'practice_' + index, name: PRACTICE_CASE[index].name },
      createdAt: time, updatedAt: time,
    };
  });
}
