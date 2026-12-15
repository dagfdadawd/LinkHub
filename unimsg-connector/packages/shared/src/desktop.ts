import type { Platform } from './message';
export type DesktopAction = 'name' | 'capture' | 'paste' | 'search';
export interface DesktopRequest {
  action: DesktopAction | 'status' | 'accept' | 'confirm' | 'discard';
  platform?: Platform;
  target?: string;
  kind?: 'p2p' | 'group';
  sender?: string;
  text?: string;
  ticket?: string;
  traceId?: string;
}
export interface DesktopResult {
  supported?: boolean;
  running?: Platform[];
  message?: string;
  target?: string;
  preview?: string;
  ticket?: string;
  traceId?: string;
  duplicate?: boolean;
}
