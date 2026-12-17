import { describe, expect, it, vi } from 'vitest';
import { act, fireEvent, render, screen, within } from '@testing-library/react';
import { ChannelTabs, type ChannelOption } from './ChannelTabs';
import { Platform } from '../../types';

const OPTIONS: ChannelOption[] = [
  { value: undefined, label: '全部', count: 2 },
  { value: Platform.FEISHU, label: '飞书', count: 1 },
  { value: Platform.DINGTALK, label: '钉钉', count: 1 },
  { value: Platform.MAIL, label: '邮箱', count: 0 },
  { value: Platform.WECHAT, label: '微信', count: 0 },
];

describe('ChannelTabs 单图标展开筛选', () => {
  it('默认收起：只露一个触发胶囊，展示当前渠道与数量', () => {
    const { container } = render(
      <ChannelTabs options={OPTIONS} value={Platform.DINGTALK} onChange={() => {}} />,
    );
    const trigger = screen.getByRole('button', { name: '渠道筛选：钉钉' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(trigger).toHaveTextContent('1');
    const panel = container.querySelector('.channel-filter__panel') as HTMLElement;
    expect(panel).toHaveAttribute('role', 'tablist');
    expect(panel).toHaveAttribute('aria-label', '渠道筛选');
    expect(panel).toHaveAttribute('aria-hidden', 'true');
    expect(container.querySelectorAll('.channel-filter__option[tabindex="0"]')).toHaveLength(0);
  });

  it('悬停展开全部选项，点击某平台后回调并收起', () => {
    const onChange = vi.fn();
    const { container } = render(<ChannelTabs options={OPTIONS} onChange={onChange} />);
    const trigger = screen.getByRole('button', { name: '渠道筛选：全部' });
    fireEvent.mouseEnter(container.querySelector('.channel-filter') as HTMLElement);
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const panel = screen.getByRole('tablist', { name: '渠道筛选' });
    expect(panel).toHaveAttribute('aria-hidden', 'false');
    expect(within(panel).getAllByRole('tab')).toHaveLength(5);

    fireEvent.click(screen.getByRole('tab', { name: /飞书/ }));
    expect(onChange).toHaveBeenCalledWith(Platform.FEISHU);
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
  });

  it('点击触发：悬停展开后点击是固定，不误关；鼠标移出不收起；再次点击才收起；Esc 可收起', () => {
    vi.useFakeTimers();
    try {
      const { container } = render(<ChannelTabs options={OPTIONS} onChange={() => {}} />);
      const root = container.querySelector('.channel-filter') as HTMLElement;
      const trigger = screen.getByRole('button', { name: '渠道筛选：全部' });

      fireEvent.mouseEnter(root);
      fireEvent.click(trigger);
      expect(trigger).toHaveAttribute('aria-expanded', 'true');
      // 已固定：鼠标离开后等待超过延迟也不会自动收起
      fireEvent.mouseLeave(root);
      act(() => {
        vi.advanceTimersByTime(600);
      });
      expect(trigger).toHaveAttribute('aria-expanded', 'true');
      fireEvent.click(trigger);
      expect(trigger).toHaveAttribute('aria-expanded', 'false');

      fireEvent.click(trigger);
      expect(trigger).toHaveAttribute('aria-expanded', 'true');
      fireEvent.keyDown(document, { key: 'Escape' });
      expect(trigger).toHaveAttribute('aria-expanded', 'false');
    } finally {
      vi.useRealTimers();
    }
  });

  it('悬停展开后点击当前选中项（触发胶囊原位）固定，再点一次收起', () => {
    vi.useFakeTimers();
    try {
      const { container } = render(<ChannelTabs options={OPTIONS} onChange={() => {}} />);
      const root = container.querySelector('.channel-filter') as HTMLElement;
      const trigger = screen.getByRole('button', { name: '渠道筛选：全部' });
      fireEvent.mouseEnter(root);
      const activeOption = screen.getByRole('tab', { name: /全部/ });
      // 悬停展开时点击原位当前项 → 固定，鼠标移出也不收起
      fireEvent.click(activeOption);
      expect(trigger).toHaveAttribute('aria-expanded', 'true');
      fireEvent.mouseLeave(root);
      act(() => {
        vi.advanceTimersByTime(600);
      });
      expect(trigger).toHaveAttribute('aria-expanded', 'true');
      // 已固定后再点当前项 → 收起
      fireEvent.click(activeOption);
      expect(trigger).toHaveAttribute('aria-expanded', 'false');
    } finally {
      vi.useRealTimers();
    }
  });

  it('鼠标离开后延迟收起；点击组件外部收起', () => {
    vi.useFakeTimers();
    try {
      const { container } = render(
        <div>
          <ChannelTabs options={OPTIONS} onChange={() => {}} />
          <button type="button">外部</button>
        </div>,
      );
      const root = container.querySelector('.channel-filter') as HTMLElement;
      const trigger = screen.getByRole('button', { name: /渠道筛选/ });
      fireEvent.mouseEnter(root);
      expect(trigger).toHaveAttribute('aria-expanded', 'true');
      fireEvent.mouseLeave(root);
      act(() => {
        vi.advanceTimersByTime(100);
      });
      expect(trigger).toHaveAttribute('aria-expanded', 'true');
      act(() => {
        vi.advanceTimersByTime(200);
      });
      expect(trigger).toHaveAttribute('aria-expanded', 'false');

      fireEvent.click(trigger);
      expect(trigger).toHaveAttribute('aria-expanded', 'true');
      fireEvent.mouseDown(screen.getByRole('button', { name: '外部' }));
      expect(trigger).toHaveAttribute('aria-expanded', 'false');
    } finally {
      vi.useRealTimers();
    }
  });

  it('键盘：Enter 展开后 Tab 可进入选项，方向键切换焦点', () => {
    render(<ChannelTabs options={OPTIONS} onChange={() => {}} />);
    const trigger = screen.getByRole('button', { name: '渠道筛选：全部' });
    fireEvent.click(trigger, { detail: 0 });
    expect(trigger).toHaveAttribute('aria-expanded', 'true');
    const tabs = screen.getAllByRole('tab');
    expect(tabs.every((tab) => tab.tabIndex === 0)).toBe(true);
    tabs[0].focus();
    fireEvent.keyDown(screen.getByRole('tablist', { name: '渠道筛选' }), { key: 'ArrowRight' });
    expect(document.activeElement).toBe(tabs[1]);
    fireEvent.keyDown(document, { key: 'Escape' });
    expect(trigger).toHaveAttribute('aria-expanded', 'false');
    expect(document.activeElement).toBe(trigger);
  });
});
