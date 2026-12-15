import { useState } from 'react';
import { Alert, Button } from 'antd';
import { SafetyCertificateOutlined } from '@ant-design/icons';
import type { DoctorReport } from '../../services/api';
import { formatDateTime } from '../../utils/format';

const CHECK_STATUS_LABEL: Record<string, string> = { pass: '通过', fail: '失败', skip: '跳过' };

export function DoctorPanel({ report }: { report: DoctorReport }) {
  const counts = report.checks.reduce(
    (acc, c) => {
      acc[c.status.toLowerCase() as 'pass' | 'fail' | 'skip'] += 1;
      return acc;
    },
    { pass: 0, fail: 0, skip: 0 },
  );
  return (
    <section className="doctor-panel" data-testid="doctor-panel" aria-label="自检结果">
      <header className="doctor-panel__head">
        <span className="doctor-panel__name">
          <SafetyCertificateOutlined /> 自检结果 · {formatDateTime(report.generatedAt)}
        </span>
        <span className="doctor-panel__sum">
          {counts.pass} 通过 · {counts.fail} 失败 · {counts.skip} 跳过
        </span>
      </header>
      <ul className="doctor-panel__list">
        {report.checks.map((c) => (
          <li
            key={c.id}
            className={`doctor-panel__row doctor-panel__row--${c.status.toLowerCase()}`}
          >
            <span className="doctor-panel__status">{CHECK_STATUS_LABEL[c.status.toLowerCase()] ?? c.status}</span>
            <div className="doctor-panel__body">
              <span className="doctor-panel__title">{c.title}</span>
              <span className="doctor-panel__detail">{c.detail}</span>
              {c.hint && <span className="doctor-panel__hint">{c.hint}</span>}
            </div>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function ConnectionDiagnostics({ runDoctor }: { runDoctor: () => Promise<DoctorReport> }) {
  const [report, setReport] = useState<DoctorReport>();
  const [running, setRunning] = useState(false);
  const [error, setError] = useState('');

  async function run(): Promise<void> {
    setRunning(true);
    setReport(undefined);
    setError('');
    try {
      setReport(await runDoctor());
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : '请稍后重试');
    } finally {
      setRunning(false);
    }
  }

  return (
    <details className="connect-card__advanced">
      <summary>连接诊断</summary>
      <div className="connect-card__advanced-content">
        <div>
          <Button icon={<SafetyCertificateOutlined />} loading={running} onClick={() => void run()}>
            一键自检
          </Button>
        </div>
        {error && <Alert showIcon type="error" message="自检失败" description={error} />}
        {report && <DoctorPanel report={report} />}
      </div>
    </details>
  );
}
