/** 仅传分项结论。此类型不包含令牌、通讯录、群名或消息正文。 */
export interface FeishuReadiness {
  checkedAt: string;
  mode: 'real' | 'mock';
  redirectUri: string;
  checks: Array<{
    id: string;
    title: string;
    status: 'pass' | 'fix' | 'manual';
    detail: string;
  }>;
}
