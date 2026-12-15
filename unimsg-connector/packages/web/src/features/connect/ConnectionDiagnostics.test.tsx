import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen } from '@testing-library/react';
import { ConnectionDiagnostics, DoctorPanel } from './ConnectionDiagnostics';

describe('DoctorPanel 一键自检结果（评审 P1-9）', () => {
  const report = {
    generatedAt: '2026-11-22T12:00:00.000Z',
    checks: [
      { group: 'env', id: 'env:feishu', title: '飞书凭据', status: 'PASS' as const, detail: '凭据齐全' },
      {
        group: 'feishu',
        id: 'feishu:send',
        title: '飞书真实发送',
        status: 'FAIL' as const,
        detail: '发送失败：无效的 app_secret',
        hint: '检查 App Secret 后重试',
      },
      { group: 'mail', id: 'mail:imap', title: '邮箱 IMAP', status: 'SKIP' as const, detail: '未配置邮箱账号' },
    ],
  };

  it('三条结论各自配色展示：计数汇总正确，FAIL 的 hint 全量可见', () => {
    render(<DoctorPanel report={report} />);
    expect(screen.getByTestId('doctor-panel')).toBeInTheDocument();
    expect(screen.getByText('1 通过 · 1 失败 · 1 跳过')).toBeInTheDocument();
    expect(screen.getByText('飞书真实发送')).toBeInTheDocument();
    expect(screen.getByText('发送失败：无效的 app_secret')).toBeInTheDocument();
    expect(screen.getByText('检查 App Secret 后重试')).toBeInTheDocument();
    expect(screen.getByText('未配置邮箱账号')).toBeInTheDocument();
    const failRow = screen.getByText('飞书真实发送').closest('.doctor-panel__row');
    expect(failRow).toHaveClass('doctor-panel__row--fail');
  });

  it('空报告：面板可渲染且计数为 0（不崩）', () => {
    render(<DoctorPanel report={{ generatedAt: '2026-11-22T12:00:00.000Z', checks: [] }} />);
    expect(screen.getByText('0 通过 · 0 失败 · 0 跳过')).toBeInTheDocument();
  });
});

it('在连接诊断里主动点击自检后显示报告', async () => {
  const runDoctor = vi.fn(async () => ({ generatedAt: '2026-11-22T12:00:00.000Z', checks: [] }));
  render(<ConnectionDiagnostics runDoctor={runDoctor} />);
  expect(runDoctor).not.toHaveBeenCalled();
  const summary = screen.getByText('连接诊断');
  fireEvent.click(summary);
  expect(summary.closest('details')).toHaveAttribute('open');
  fireEvent.click(screen.getByRole('button', { name: /一键自检/ }));
  expect(await screen.findByTestId('doctor-panel')).toBeInTheDocument();
  expect(runDoctor).toHaveBeenCalledOnce();
});
