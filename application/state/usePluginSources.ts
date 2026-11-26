import { useCallback, useEffect, useState } from 'react';
import { huntianBridge } from '../../infrastructure/services/huntianBridge';

export function usePluginSources() {
  const [sources, setSources] = useState<HuntianPluginSource[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const reload = useCallback(async () => {
    const values = await huntianBridge.require().listPluginSources?.();
    if (!values) throw new Error('Source management unavailable');
    setSources(values);
  }, []);
  useEffect(() => { void reload().catch((cause) => setError(String(cause))); }, [reload]);
  const mutate = async (operation: () => Promise<unknown>) => {
    setBusy(true); setError(null);
    try { await operation(); await reload(); window.dispatchEvent(new Event('huntian:plugin-packages-changed')); return true; }
    catch (cause) { setError(String(cause)); return false; }
    finally { setBusy(false); }
  };
  return { sources, error, busy,
    add: (name: string, address: string) => mutate(async () => huntianBridge.require().addPluginSource?.({ name, address })),
    update: (source: HuntianPluginSource, name: string, enabled: boolean) => mutate(async () => huntianBridge.require().updatePluginSource?.({ id: source.id, name, enabled })),
    remove: (id: string, disablePlugins: boolean) => mutate(async () => huntianBridge.require().removePluginSource?.(id, disablePlugins)),
  };
}
