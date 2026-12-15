import { Platform } from './message';

/** 课堂演练数据。与真实身份、通讯录、平台投递完全隔离。 */
export const PRACTICE_CASE = [
  { platform: Platform.DINGTALK, label: '钉钉', name: '周宁', kind: 'group', title: '赛务协调群',
    body: '答辩安排已确认。地点是实训楼 B302，参赛同学请在 13:30 前签到。投影仪和麦克风已调试好。' },
  { platform: Platform.FEISHU, label: '飞书', name: '陈老师', kind: 'p2p', title: '陈老师',
    body: '请核对答辩安排，告诉我教室、签到时间和设备情况。明天 16:00 前回复，谢谢！' },
] as const;

export interface PracticeContact {
  key: string;
  platform: Platform;
  label: string;
  kind: 'p2p' | 'group';
  title: string;
  members: string[];
  sample: string;
}

/** 只给演练收件箱使用。会话 ID 与真实名录分区，姓名仅用作展示。 */
export const PRACTICE_DIRECTORY: PracticeContact[] = [
  ...PRACTICE_CASE.map((item) => ({
    key: item.platform, platform: item.platform, label: item.label, kind: item.kind,
    title: item.title, members: ({ dingtalk: ['周宁', '林悦'], feishu: ['陈老师'] } as Record<string, string[]>)[item.platform],
    sample: ({ dingtalk: '答辩安排变更，签到时间调整为 13:15。', feishu: '答辩签到时间有调整吗？请告诉我最新安排。' } as Record<string, string>)[item.platform],
  })),
  { key: 'feishu-group', platform: Platform.FEISHU, label: '飞书', kind: 'group', title: '答辩工作群',
    members: ['陈老师', '林悦'], sample: '请各组在答辩前确认设备和签到地点。' },
  { key: 'dingtalk-direct', platform: Platform.DINGTALK, label: '钉钉', kind: 'p2p', title: '周宁',
    members: ['周宁'], sample: '我已核实签到时间。还需要准备纸质材料吗？' },
];

export const practiceConversation = (contact: PracticeContact) => ({
  id: 'practice:session:' + contact.key, type: contact.kind, title: contact.title,
});

export function practiceDirectoryEntry(key?: string) {
  return PRACTICE_DIRECTORY.find(entry => entry.key === key);
}
