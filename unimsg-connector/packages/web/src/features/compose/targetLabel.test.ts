/**
 * 「新建发送」目标名的回归：列表里不能出现平台原始 ID。
 *
 * 线上真实反馈：发送给列表里显示的是 `ou_11111111111111111111111111123456` 这种串，
 * 客户根本看不出这是发给谁——收件箱里明明有人名。
 */
import { describe, expect, it } from 'vitest';
import { looksLikePlatformId, pickTargetLabel } from './ComposeModal';

describe('发送目标的展示名', () => {
  it('平台原始 ID 会被识别出来（不能直接当名字展示）', () => {
    expect(looksLikePlatformId('ou_11111111111111111111111111123456')).toBe(true);
    expect(looksLikePlatformId('oc_demo_group_123456')).toBe(true);
    expect(looksLikePlatformId('cidPreview02')).toBe(true);
    expect(looksLikePlatformId('cli_0000000000000000')).toBe(true);
  });

  it('人起的名字不会被误判成 ID', () => {
    expect(looksLikePlatformId('Jarvis')).toBe(false);
    expect(looksLikePlatformId('LinkHub 测试群')).toBe(false);
    expect(looksLikePlatformId('贺子晴（测试用')).toBe(false);
    expect(looksLikePlatformId('')).toBe(false);
    expect(looksLikePlatformId(undefined)).toBe(false);
  });

  it('有可读名就用可读名', () => {
    expect(pickTargetLabel('Jarvis', 'oc_test_direct_123456', 'p2p')).toBe('Jarvis');
    expect(pickTargetLabel('LinkHub 测试群', 'oc_abc', 'group')).toBe('LinkHub 测试群');
  });

  it('只有 ID 时退成「单聊/群聊 · …尾部」，不再铺一长串', () => {
    const label = pickTargetLabel('ou_11111111111111111111111111123456', 'ou_11111111111111111111111111123456', 'p2p');
    expect(label).toBe('单聊 · …123456');
    expect(label).not.toContain('ou_11111111');
    expect(pickTargetLabel(undefined, 'oc_demo_group_123456', 'group')).toBe('群聊 · …123456');
  });

  it('既没有名字也没有 ID 时给中性兜底，不崩', () => {
    expect(pickTargetLabel(undefined, '', undefined)).toBe('未命名单聊');
    expect(pickTargetLabel('（未命名会话）', '', 'group')).toBe('未命名群聊');
  });
});