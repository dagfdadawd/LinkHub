import { useLocation, useNavigate } from 'react-router-dom';

export function settingsSearch(search: string, tab: string | null, traceId?: string) {
  const params = new URLSearchParams(search);
  if (tab) params.set('settings', tab);
  else params.delete('settings');

  if (tab === 'trace' && traceId) params.set('traceId', traceId);
  else params.delete('traceId');

  return params.toString();
}

export function useSettingsNavigation() {
  const { pathname, search, hash, state } = useLocation();
  const navigate = useNavigate();
  const params = new URLSearchParams(search);

  return {
    tab: params.get('settings') || null,
    traceId: params.get('traceId') || undefined,
    setSettings(tab: string | null, traceId?: string) {
      navigate({ pathname, search: settingsSearch(search, tab, traceId), hash }, { replace: true, state });
    },
  };
}
