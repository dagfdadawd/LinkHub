import {
  useCallback,
  useEffect,
  useId,
  useLayoutEffect,
  useRef,
  useState,
  type CSSProperties,
  type FocusEvent as ReactFocusEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from 'react';
import { AppstoreOutlined } from '@ant-design/icons';
import { Platform } from '../../types';
import { PLATFORM_META } from '../../utils/format';
import { PlatformGlyph } from '../../components/PlatformGlyph';
import './channel-tabs-apple.css';

export interface ChannelOption {
  value?: Platform;
  label: string;
  count: number;
}

/** 指针离开整个组件后的收起延迟：留一段缓冲，鼠标扫过缝隙时不会闪收 */
const CLOSE_DELAY_MS = 220;

/**
 * 渠道筛选：默认只占一个「当前渠道」胶囊（图标 + 数量），
 * 悬停 / 点击 / 键盘唤起时从胶囊原位丝滑展开成完整选项浮层，
 * 选中后回调并收起。浮层绝对定位，展开过程不挤压列表布局。
 *
 * 数量由调用方按「除平台外的其他筛选」算好传进来——这样切换渠道时
 * 数字不会因为自身筛选而坍缩，搜索时又能跟着结果变化。
 */
export function ChannelTabs({
  options,
  value,
  onChange,
}: {
  options: ChannelOption[];
  value?: Platform;
  onChange: (platform?: Platform) => void;
}) {
  const [open, setOpen] = useState(false);
  const [chipWidth, setChipWidth] = useState(46);
  const panelId = useId();

  const rootRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const optionRefs = useRef<Array<HTMLButtonElement | null>>([]);
  const closeTimer = useRef<number | null>(null);
  /** 展开来源：hover 时点击触发按钮视为「固定展开」，再次点击才收起 */
  const openBy = useRef<'hover' | 'click' | 'key' | null>(null);

  const current = options.find((opt) => opt.value === value) ?? options[0];
  const currentIndex = current ? options.indexOf(current) : 0;

  const clearCloseTimer = useCallback(() => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current);
      closeTimer.current = null;
    }
  }, []);

  const closePanel = useCallback(
    (restoreFocus = false) => {
      clearCloseTimer();
      openBy.current = null;
      setOpen(false);
      if (restoreFocus) triggerRef.current?.focus();
    },
    [clearCloseTimer],
  );

  const openPanel = useCallback(
    (source: 'hover' | 'click' | 'key') => {
      clearCloseTimer();
      openBy.current = source;
      setOpen(true);
    },
    [clearCloseTimer],
  );

  useEffect(() => clearCloseTimer, [clearCloseTimer]);

  // 触发胶囊的实时宽度 → 展开动效的起始裁切尺寸，保证从胶囊原位长出
  useLayoutEffect(() => {
    const el = triggerRef.current;
    if (!el) return;
    const sync = () => {
      const width = Math.round(el.getBoundingClientRect().width);
      if (width > 0) setChipWidth(width);
    };
    sync();
    if (typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(sync);
    observer.observe(el);
    return () => observer.disconnect();
  }, [value, current?.count, options.length]);

  // 展开期间：点击外部 / Esc 收起
  useEffect(() => {
    if (!open) return;
    const handleOutside = (event: MouseEvent) => {
      if (rootRef.current && !rootRef.current.contains(event.target as Node)) closePanel();
    };
    const handleEscape = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      const focusInside = Boolean(rootRef.current?.contains(document.activeElement));
      closePanel(focusInside);
    };
    document.addEventListener('mousedown', handleOutside, true);
    document.addEventListener('keydown', handleEscape);
    return () => {
      document.removeEventListener('mousedown', handleOutside, true);
      document.removeEventListener('keydown', handleEscape);
    };
  }, [open, closePanel]);

  const focusOption = (index: number) => {
    const list = optionRefs.current.filter(Boolean) as HTMLButtonElement[];
    if (!list.length) return;
    const next = ((index % list.length) + list.length) % list.length;
    list[next]?.focus();
  };

  const handleMouseEnter = () => {
    clearCloseTimer();
    if (!open) openPanel('hover');
  };

  const handleMouseLeave = () => {
    // 点击固定（或键盘展开）后，鼠标移出也保持展开；再点一次触发按钮才收起
    if (openBy.current === 'click' || openBy.current === 'key') return;
    // 键盘焦点正停在选项上时不因鼠标划出而收起
    const active = document.activeElement;
    if (active && panelRef.current?.contains(active)) return;
    clearCloseTimer();
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null;
      openBy.current = null;
      setOpen(false);
    }, CLOSE_DELAY_MS);
  };

  const handleTriggerClick = (event: ReactMouseEvent<HTMLButtonElement>) => {
    clearCloseTimer();
    const source = event.detail === 0 ? 'key' : 'click';
    if (!open) {
      openPanel(source);
      return;
    }
    if (openBy.current === 'hover') {
      // 悬停已展开时点击 = 固定住面板，而不是又把它关掉
      openBy.current = source;
      return;
    }
    closePanel();
  };

  const handleTriggerKeyDown = (event: ReactKeyboardEvent<HTMLButtonElement>) => {
    if (event.key === 'ArrowDown' || event.key === 'ArrowRight') {
      event.preventDefault();
      if (!open) openPanel('key');
      const target = currentIndex >= 0 ? currentIndex : 0;
      window.requestAnimationFrame(() => focusOption(target));
    }
  };

  const handlePanelKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const list = optionRefs.current.filter(Boolean) as HTMLButtonElement[];
    const index = list.indexOf(document.activeElement as HTMLButtonElement);
    if (index < 0) return;
    if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
      event.preventDefault();
      focusOption(index + 1);
    } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
      event.preventDefault();
      focusOption(index - 1);
    } else if (event.key === 'Home') {
      event.preventDefault();
      focusOption(0);
    } else if (event.key === 'End') {
      event.preventDefault();
      focusOption(list.length - 1);
    }
  };

  const handleBlur = (event: ReactFocusEvent<HTMLDivElement>) => {
    const next = event.relatedTarget as Node | null;
    if (next && rootRef.current?.contains(next)) return;
    if (open) closePanel();
  };

  const handleSelect = (opt: ChannelOption) => {
    const isCurrent = opt.value === value;
    // 展开后第一项/当前项就在触发胶囊原位：悬停展开时点它 = 固定；
    // 已固定（或键盘展开）时再点它 = 收起；其它项照常切换并收起
    if (isCurrent && openBy.current === 'hover') {
      clearCloseTimer();
      openBy.current = 'click';
      return;
    }
    if (isCurrent && (openBy.current === 'click' || openBy.current === 'key')) {
      closePanel();
      return;
    }
    clearCloseTimer();
    openBy.current = null;
    setOpen(false);
    onChange(opt.value);
    triggerRef.current?.focus();
  };

  if (!current) return null;

  return (
    <div
      ref={rootRef}
      className={`channel-filter${open ? ' is-open' : ''}`}
      style={{ '--cf-chip-w': `${chipWidth}px` } as CSSProperties}
      onMouseEnter={handleMouseEnter}
      onMouseLeave={handleMouseLeave}
      onBlur={handleBlur}
    >
      <button
        ref={triggerRef}
        type="button"
        className={`channel-filter__trigger${value ? ' has-selection' : ''}`}
        aria-label={`渠道筛选：${current.label}`}
        aria-haspopup="true"
        aria-expanded={open}
        aria-controls={panelId}
        title={`渠道筛选：${current.label}`}
        onClick={handleTriggerClick}
        onKeyDown={handleTriggerKeyDown}
      >
        <span className="channel-filter__trigger-icon">
          {current.value ? (
            <PlatformGlyph platform={current.value} size={15} />
          ) : (
            <AppstoreOutlined style={{ fontSize: 15 }} aria-hidden="true" />
          )}
        </span>
        <span className="channel-filter__trigger-count">{current.count}</span>
      </button>

      <div
        id={panelId}
        ref={panelRef}
        className="channel-filter__panel"
        role="tablist"
        aria-label="渠道筛选"
        aria-hidden={!open}
        onKeyDown={handlePanelKeyDown}
      >
        {options.map((opt, index) => {
          const active = opt.value === value;
          return (
            <button
              key={opt.label}
              ref={(node) => {
                optionRefs.current[index] = node;
              }}
              type="button"
              role="tab"
              aria-selected={active}
              tabIndex={open ? 0 : -1}
              className={`channel-filter__option${active ? ' is-active' : ''}`}
              style={{ '--cf-i': index } as CSSProperties}
              onClick={() => handleSelect(opt)}
            >
              {opt.value ? (
                <PlatformGlyph platform={opt.value} size={14} />
              ) : (
                <AppstoreOutlined style={{ fontSize: 14 }} aria-hidden="true" />
              )}
              <span className="channel-filter__label">{opt.label}</span>
              <span className="channel-filter__count">{opt.count}</span>
            </button>
          );
        })}
      </div>
    </div>
  );
}

/** 默认渠道项：全部 + 各平台（数量由调用方填入） */
export const CHANNEL_DEFS: Array<{ value?: Platform; label: string }> = [
  { value: undefined, label: '全部' },
  { value: Platform.FEISHU, label: PLATFORM_META[Platform.FEISHU].name },
  { value: Platform.DINGTALK, label: PLATFORM_META[Platform.DINGTALK].name },
  { value: Platform.MAIL, label: PLATFORM_META[Platform.MAIL].name },
  { value: Platform.WECHAT, label: PLATFORM_META[Platform.WECHAT].name },
];
