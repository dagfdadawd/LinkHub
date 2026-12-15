/**
 * 邮箱添加表单（个人版核心）：服务商预设 → 邮箱地址 → 授权码 → 测试 → 保存。
 *
 * 安全：
 *  - 授权码用 password 输入（可点眼睛显示），测试或保存时发给当前 LinkHub 服务；
 *  - 不写 localStorage、不进 URL、不进日志；测试连接后端只做登录自检、不落盘。
 */
import { useEffect, useRef, useState } from 'react';
import {
  Alert,
  App as AntApp,
  Button,
  Collapse,
  Form,
  Input,
  InputNumber,
  Select,
} from 'antd';
import {
  ExportOutlined,
  LinkOutlined,
  SaveOutlined,
  ThunderboltOutlined,
} from '@ant-design/icons';
import type { MailAccountInput, MailAccountTestResult } from '../../services/api';
import { store } from '../../store';
import { QQ_MAIL_AUTH_GUIDE, MAIL_PROVIDERS, findMailProvider } from './mailProviders';

export interface MailFormValues {
  provider: string;
  address: string;
  authCode: string;
  label?: string;
  imapHost?: string;
  imapPort?: number;
  smtpHost?: string;
  smtpPort?: number;
}

/** 表单值 → 接口请求体：去空格、只带非空字段（避免把空字符串写到后端配置） */
export function buildMailAccountInput(values: MailFormValues): MailAccountInput {
  const preset = findMailProvider(values.provider);
  const imapHost = values.imapHost?.trim();
  const smtpHost = values.smtpHost?.trim();
  return {
    provider: values.provider,
    address: values.address.trim(),
    authCode: values.authCode.trim(),
    ...(values.label?.trim() ? { label: values.label.trim() } : preset ? { label: preset.label } : {}),
    ...(imapHost ? { imapHost } : {}),
    ...(typeof values.imapPort === 'number' ? { imapPort: values.imapPort } : {}),
    ...(smtpHost ? { smtpHost } : {}),
    ...(typeof values.smtpPort === 'number' ? { smtpPort: values.smtpPort } : {}),
  };
}

export function MailAccountForm({
  onSaved,
  onCancel,
  isolated = false,
}: {
  isolated?: boolean;
  /** 保存成功后刷新授权中心 / 账号页并收起表单 */
  onSaved?: () => void;
  onCancel?: () => void;
}) {
  const { message, modal } = AntApp.useApp();
  const [form] = Form.useForm<MailFormValues>();
  const provider = Form.useWatch('provider', form);
  const preset = findMailProvider(provider);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [result, setResult] = useState<MailAccountTestResult | null>(null);
  // 表单值或测试请求每变化一次都递增；不额外保存一份含授权码的表单快照。
  const revision = useRef(0);
  const [verifiedRevision, setVerifiedRevision] = useState<number | null>(null);
  useEffect(() => () => { revision.current += 1; }, []);

  function invalidateTest(): void {
    revision.current += 1;
    setVerifiedRevision(null);
    setResult(null);
    setTesting(false);
  }

  /** 切换服务商：自动带出官方 IMAP/SMTP 预设，用户仍可在高级设置里覆盖 */
  function applyProvider(value: string): void {
    const next = findMailProvider(value);
    if (!next) return;
    form.setFieldsValue({
      imapHost: next.imapHost,
      imapPort: next.imapPort,
      smtpHost: next.smtpHost,
      smtpPort: next.smtpPort,
    });
  }

  async function validateValues(): Promise<MailFormValues | undefined> {
    try {
      return await form.validateFields();
    } catch {
      return undefined;
    }
  }

  async function handleTest(): Promise<void> {
    const request = ++revision.current;
    setTesting(true);
    setResult(null);
    setVerifiedRevision(null);
    try {
      const values = await validateValues();
      if (!values || request !== revision.current) return;
      const res = await store.mailAccountTest(buildMailAccountInput(values));
      if (request !== revision.current) return;
      setResult(res);
      if (res.ok) setVerifiedRevision(request);
      if (res.ok) message.success(res.message ?? '邮箱连接测试通过');
      else message.error(res.message ?? '邮箱连接测试失败，请检查授权码与服务器地址');
    } catch (e) {
      if (request !== revision.current) return;
      const failure: MailAccountTestResult = {
        ok: false,
        message: e instanceof Error ? e.message : '测试连接失败，请检查 LinkHub 是否在运行',
      };
      setResult(failure);
      message.error(failure.message ?? '测试连接失败');
    } finally {
      if (request === revision.current) setTesting(false);
    }
  }

  async function handleSave(): Promise<void> {
    const request = revision.current;
    const values = await validateValues();
    if (!values || request !== revision.current) return;
    const testedOk = verifiedRevision === request;
    // 未测试 / 测试失败的账号保存后是「未验证」：给一次明确确认，避免客户以为已连上（P2-3）
    if (!testedOk) {
      const confirmed = await new Promise<boolean>((resolve) => {
        modal.confirm({
          title: '还没有通过连接测试',
          content: '保存后账号会标记为「未验证」，需要在保存后的账号旁点「测试验证」，通过后才会真实收信。仍要保存吗？',
          okText: '仍然保存',
          cancelText: '再测试一次',
          onOk: () => resolve(true),
          onCancel: () => resolve(false),
        });
      });
      if (!confirmed || request !== revision.current) return;
    }
    setSaving(true);
    try {
      // 测试已通过：让后端 verify:true 再校验一次并直接标记「已验证」；
      // 未测试/失败则保存为「未验证」（仍需测试连接后才算就绪）。
      await store.mailAccountCreate({
        ...buildMailAccountInput(values),
        ...(testedOk ? { verify: true } : {}),
      });
      message.success(
        testedOk
          ? '邮箱账号已保存并生效（已通过测试验证，可直接真实收信；第一次只从新邮件开始收，不会导入历史邮件）。'
          : '邮箱账号已保存为未验证账号：在账号列表点「测试验证」，通过后才会真实收信（第一次只从新邮件开始收，不会导入历史邮件）。',
      );
      form.resetFields();
      form.setFieldsValue({
        provider: 'qq',
        imapHost: 'imap.qq.com',
        imapPort: 993,
        smtpHost: 'smtp.qq.com',
        smtpPort: 465,
      });
      invalidateTest();
      onSaved?.();
    } catch (e) {
      message.error(e instanceof Error ? e.message : '保存邮箱账号失败，请稍后重试');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="mail-form" data-testid="mail-account-form">
      {preset && (
        <div className="mail-form__help">
          <span>{preset.helpText}</span>
          {preset.helpUrl && (
            <a href={preset.helpUrl} target="_blank" rel="noreferrer">
              {provider === 'outlook' ? '查看微软连接要求' : provider === 'gmail' ? '打开 Google 应用专用密码页' : provider === 'icloud' ? '打开 Apple 账户管理页' : `打开 ${preset.label}网页版`}
              <ExportOutlined />
            </a>
          )}
          {provider === 'qq' && (
            <a href={QQ_MAIL_AUTH_GUIDE} target="_blank" rel="noopener noreferrer">查看 QQ 邮箱官方开通图解<ExportOutlined /></a>
          )}
        </div>
      )}

      <Form
        form={form}
        disabled={saving}
        layout="vertical"
        requiredMark={false}
        initialValues={{
          provider: 'qq',
          imapHost: 'imap.qq.com',
          imapPort: 993,
          smtpHost: 'smtp.qq.com',
          smtpPort: 465,
        }}
        onValuesChange={(changed) => {
          invalidateTest();
          if (String(changed.provider ?? '')) applyProvider(String(changed.provider));
        }}
      >
        <div className="mail-form__grid">
          <Form.Item
            name="provider"
            label="服务商"
            rules={[{ required: true, message: '请选择邮箱服务商' }]}
          >
            <Select
              options={MAIL_PROVIDERS.filter((p) => !isolated || p.value !== 'custom').map((p) => ({ value: p.value, label: p.label }))}
              placeholder="选择邮箱服务商"
            />
          </Form.Item>
          <Form.Item
            name="address"
            label="邮箱地址"
            rules={[
              { required: true, message: '请填写邮箱地址' },
              { type: 'email', message: '邮箱地址格式不正确' },
            ]}
          >
            <Input placeholder="you@qq.com" autoComplete="username" />
          </Form.Item>
        </div>

        <Form.Item
          name="authCode"
          label="授权码"
          extra="授权码不是邮箱登录密码。按上方说明生成后粘贴，再点「测试连接」。改动邮箱或授权码后需重新测试。"
          rules={[{ required: true, message: '请填写邮箱授权码（不是登录密码）' }]}
        >
          <Input.Password placeholder="粘贴邮箱授权码" autoComplete="off" />
        </Form.Item>

        {!isolated && <Collapse
          ghost
          size="small"
          className="mail-form__advanced"
          items={[
            {
              key: 'advanced',
              label: '高级设置（收信 / 发信服务器，一般不用改）',
              // 折叠时也保持字段注册：测试连接 / 保存需要平台预设的服务器与端口
              forceRender: true,
              children: (
                <div className="mail-form__grid">
                  <Form.Item
                    name="imapHost"
                    label="收信服务器地址"
                    rules={
                      provider === 'custom'
                        ? [{ required: true, message: '请填写收信服务器地址' }]
                        : []
                    }
                  >
                    <Input placeholder="imap.example.com" />
                  </Form.Item>
                  <Form.Item name="imapPort" label="收信端口">
                    <InputNumber min={1} max={65535} style={{ width: '100%' }} />
                  </Form.Item>
                  <Form.Item
                    name="smtpHost"
                    label="发信服务器地址"
                    rules={
                      provider === 'custom'
                        ? [{ required: true, message: '请填写发信服务器地址' }]
                        : []
                    }
                  >
                    <Input placeholder="smtp.example.com" />
                  </Form.Item>
                  <Form.Item name="smtpPort" label="发信端口">
                    <InputNumber min={1} max={65535} style={{ width: '100%' }} />
                  </Form.Item>
                </div>
              ),
            },
          ]}
        />}
      </Form>

      {result && (
        <Alert
          className="mail-form__result"
          data-testid="mail-test-result"
          type={result.ok ? 'success' : 'error'}
          showIcon
          message={result.ok ? '连接测试通过' : '连接测试失败'}
          description={
            <div>
              <div>
                {result.ok
                  ? (result.message ?? '收信 / 发信服务器都登录成功。')
                  : (result.message ?? '请检查邮箱地址、授权码（不是登录密码）和邮箱服务商的收信设置。')}
              </div>
              {!result.ok && (
                <div className="mail-form__hint-source">
                  请核对邮箱地址、授权码（不是登录密码）和收信服务器；如果是部署配置里的旧账号，请让管理员修改后重新打开 LinkHub。
                </div>
              )}
              {result.details && result.details.length > 0 && (
                <details className="mail-form__tech">
                  <summary>技术详情（给管理员看）</summary>
                  <ul className="mail-form__checks">
                    {result.details.map((item) => (
                      <li key={item}>{item}</li>
                    ))}
                  </ul>
                </details>
              )}
            </div>
          }
        />
      )}

      <div className="mail-form__actions">
        <Button
          icon={<ThunderboltOutlined />}
          loading={testing}
          disabled={saving}
          onClick={() => void handleTest()}
        >
          测试连接
        </Button>
        <span className="mail-form__test-note">测试会真实连接一次邮箱服务器（不会保存账号）</span>
        <Button
          type="primary"
          icon={<SaveOutlined />}
          loading={saving}
          disabled={testing}
          onClick={() => void handleSave()}
        >
          保存账号
        </Button>
        {onCancel && (
          <Button type="text" disabled={saving} onClick={onCancel}>
            取消
          </Button>
        )}
      </div>
      <div className="mail-form__note">
        <LinkOutlined /> 测试和保存会把授权码发给当前 LinkHub 服务，保存后由服务端保管。请只在可信的服务上操作。验证通过后只接收新邮件，不导入历史邮件。
      </div>
    </div>
  );
}
