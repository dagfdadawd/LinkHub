import { Typography } from 'antd';

// 只复制固定的申请说明，不把本次授权链接、设备码或账号带进给管理员的消息。
const REQUEST_TEXT = '我想在 LinkHub 用本人钉钉账号收发消息，请帮我核对本组织是否允许使用钉钉命令行工具（CLI）。如果收到我的申请卡片，请按组织规定审批。';
const OFFICIAL_GUIDE = 'https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli/blob/main/README_zh.md';

/** 两种登录走同一套组织审批，回来重试的按钮不同。 */
export function DingTalkAuthSteps({ device, switching, hasLink }: {
  device: boolean;
  switching: boolean;
  hasLink: boolean;
}) {
  return (
    <>
      <ol className="personal-modal__steps" data-testid={device ? 'device-login-steps' : 'browser-login-steps'}>
        {device ? (
          <li>点「打开授权页」。在钉钉官方页核对授权码，空白才粘贴下方的码。若不一致，停止授权，点「重新获取授权码」。</li>
        ) : (
          <li>在本机打开的钉钉官方页登录。没弹出就点{hasLink ? '「打开授权页」' : '「重新发起」，或改用设备码登录'}。如果打开的是开发者后台，请返回这里，不用创建应用。</li>
        )}
        <li>如需扫码，用本人的钉钉扫码。选要收发消息的组织，核对账号和权限，再按页面提示授权（如「同意」）。</li>
        <li>若提示组织未开通，点「立即申请」，请让组织管理员允许使用钉钉命令行工具。批准后回这里点{device ? '「重新获取授权码」' : '「重新发起」'}。</li>
        <li>{switching
          ? '换号授权后，回到 LinkHub 点「我已登录，刷新状态」，确认显示的是新账号。'
          : '回到 LinkHub 等弹窗关闭，钉钉卡片会刷新。没关就点「我已登录，刷新状态」。'}
        </li>
      </ol>
      <details className="personal-modal__details" data-testid="dingtalk-approval-help">
        <summary>组织未开通、找不到申请入口或审批通过后怎么办？</summary>
        <p>普通成员不用进后台。先核对组织；没有申请入口时，可把下面的说明发给组织管理员。不要转发授权码或授权链接。</p>
        <Typography.Paragraph copyable={{ text: REQUEST_TEXT, tooltips: ['复制给管理员的说明', '已复制'] }}>
          {REQUEST_TEXT}
        </Typography.Paragraph>
        <p>组织管理员：在钉钉收到的申请卡片里审批。若没有卡片，在钉钉开发者平台核对组织，再到「CLI 访问管理」按需开启。</p>
        <p>审批通过后要重新授权，不能只刷新。弹窗已关就从「连接账号 → 钉钉」重新进入本人登录。</p>
        <a href={OFFICIAL_GUIDE} target="_blank" rel="noopener noreferrer">钉钉官方说明：开始使用与组织审批</a>
      </details>
    </>
  );
}

/** 授权、接收订阅和真实消息往返必须分开确认。此处没有代发或自动发信。 */
export function DingTalkSelfTest() {
  return (
    <details className="personal-modal__details" data-testid="dingtalk-self-test">
      <summary>授权后，怎样确认本人能收也能发？</summary>
      <ol className="personal-modal__steps">
        <li>回到「连接账号 → 钉钉」点「刷新状态」。若接收还没就绪，先按卡片提示处理，不必反复登录。</li>
        <li>显示「已就绪」后，点「新建发送 → 钉钉 → 个人」，选同意测试的同事。有「发送身份」时选「本人」，核对收件人再点「发送」。</li>
        <li>请对方在钉钉中确认发件人是你，再回复一条新消息。回「收件箱 → 钉钉」打开同一会话，看到这条回复才算完成收发测试。</li>
      </ol>
    </details>
  );
}
