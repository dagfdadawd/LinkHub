import { useEffect, useState } from 'react';
import { useSession, type Session } from '../services/session';
import { services, store } from '../store';
import { useAppState } from './useAppState';

type MachineRole = 'owner' | 'member' | 'unverified';
export type ConnectionRole = MachineRole | 'pending' | 'isolated' | 'legacy' | 'review';

/** 只根据当前会话和部署模式决定入口。权限仍由服务端逐个请求校验。 */
export function useConnectionAccess() {
  const { health, demoMode, loading } = useAppState();
  const session = useSession();
  const [check, setCheck] = useState(0);
  const [result, setResult] = useState<{ session: Session; check: number; role: MachineRole }>();
  const isolated = health?.accountIsolation === true;
  const review = health?.reviewServer === true;
  const needsCheck = !!session && !!health && !demoMode && !isolated && !review;
  useEffect(() => {
    if (!session || !needsCheck) return;
    let active = true;
    const finish = (role: MachineRole) => { if (active) setResult({ session, check, role }); };
    void (async () => {
      try {
        const status = await services.api.authStatus();
        if (status.user?.id !== session.user.id) return finish('unverified');
        finish(status.machineOwner?.id === session.user.id ? 'owner' : 'member');
      } catch {
        finish('unverified');
      }
    })();
    return () => { active = false; };
  }, [session, needsCheck, check]);
  // 切换后第一帧就丢弃上一位的结果，不能等 useEffect 才隐藏配置按钮。
  const role: ConnectionRole = review ? 'review'
    : isolated ? 'isolated'
    : !session || demoMode ? 'legacy'
    : !health ? (loading ? 'pending' : 'unverified')
    : result?.session === session && result.check === check ? result.role : 'pending';
  return {
    role,
    canConfigure: role === 'legacy' || role === 'isolated' || role === 'owner',
    retry: () => {
      setCheck((n) => n + 1);
      if (!health) void store.refreshHealth();
    },
  };
}
