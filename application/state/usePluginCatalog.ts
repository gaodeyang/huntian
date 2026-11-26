import { useEffect, useRef, useState } from 'react';
import { huntianBridge } from '../../infrastructure/services/huntianBridge';

type ReadmeState = { id: string; token?: string; attempt: number; status: 'loading' | 'ready' | 'error'; text: string; error: string | null };
export function usePluginCatalog(selectedId: string | null, sourceId = 'official') {
  const [entries, setEntries] = useState<HuntianPluginCatalogEntry[]>([]);
  const [listStatus, setListStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [source, setSource] = useState<HuntianPluginCatalogSnapshot['source']>('builtin');
  const [listError, setListError] = useState<string | null>(null);
  const [listAttempt, setListAttempt] = useState(0);
  const [readmeState, setReadmeState] = useState<ReadmeState | null>(null);
  const [readmeAttempt, setReadmeAttempt] = useState(0);
  const [imageState, setImageState] = useState<{ id: string; token?: string; sourceId: string; images: Record<string, string> } | null>(null);
  const [installError, setInstallError] = useState<{ id: string; message: string } | null>(null);
  const [busy, setBusy] = useState(false);
  const [sourceBinding, setSourceBinding] = useState<HuntianPluginSource | null>(null);
  const installing = useRef(false);
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);
  useEffect(() => {
    let active = true;
    setListStatus('loading'); setListError(null);
    void (async () => {
      try {
        const bridge = huntianBridge.get();
        if (!bridge?.listPluginCatalog) throw new Error('Catalog browsing unavailable');
        const list = await bridge.listPluginCatalog(sourceId);
        if (active) { setEntries(list.entries); setSource(list.source); setListError(list.error); setListStatus('ready'); }
      } catch (cause) { if (active) { setListStatus('error'); setListError(String(cause)); } }
    })();
    return () => { active = false; };
  }, [listAttempt, sourceId]);
  useEffect(() => {
    let active = true;
    setSourceBinding(null);
    if (selectedId) void huntianBridge.get()?.getPluginSourceBinding?.(selectedId).then((binding) => { if (active) setSourceBinding(binding); }).catch((cause) => { if (active) setInstallError({ id: selectedId, message: String(cause) }); });
    return () => { active = false; };
  }, [selectedId, sourceId]);
  const selectionToken = entries.find((entry) => entry.id === selectedId)?.selectionToken;
  useEffect(() => {
    if (!selectedId) return;
    let active = true;
    const base = { id: selectedId, token: selectionToken, attempt: readmeAttempt, text: '', error: null };
    setReadmeState({ ...base, status: 'loading' });
    void (async () => {
      try {
        const bridge = huntianBridge.get();
        if (!bridge?.getPluginCatalogReadme) throw new Error('README retrieval unavailable');
        const text = await bridge.getPluginCatalogReadme(selectedId, selectionToken, sourceId);
        if (active) setReadmeState({ ...base, status: 'ready', text });
      } catch (cause) { if (active) setReadmeState({ ...base, status: 'error', error: String(cause) }); }
    })();
    return () => { active = false; };
  }, [selectedId, selectionToken, readmeAttempt, sourceId]);
  useEffect(() => {
    let active = true;
    if (selectedId && selectionToken) {
      void huntianBridge.get()?.getPluginCatalogReadmeImages?.(selectedId, selectionToken, sourceId)
        .then((images) => { if (active) setImageState({ id: selectedId, token: selectionToken, sourceId, images }); })
        .catch(() => { if (active) setImageState(null); });
    }
    return () => { active = false; };
  }, [selectedId, selectionToken, sourceId, readmeAttempt]);
  const currentReadme = readmeState?.id === selectedId && readmeState.token === selectionToken && readmeState.attempt === readmeAttempt ? readmeState : null;
  return {
    entries, listStatus, listError, source, sourceBinding,
    readmeImages: imageState?.id === selectedId && imageState.token === selectionToken && imageState.sourceId === sourceId ? imageState.images : {},
    readme: currentReadme?.status === 'ready' ? currentReadme.text : null,
    readmeStatus: currentReadme?.status ?? (selectedId ? 'loading' : 'idle'),
    readmeError: currentReadme?.error ?? null,
    error: installError?.id === selectedId ? installError.message : null,
    busy,
    retryList: () => setListAttempt((attempt) => attempt + 1),
    retryReadme: () => setReadmeAttempt((attempt) => attempt + 1),
    async install(id: string, acceptedSourceId?: string, clearPreviousSource = false) {
      if (installing.current) return;
      installing.current = true;
      setBusy(true); setInstallError(null);
      try {
        const bridge = huntianBridge.require();
        if (!bridge.installCatalogPlugin) throw new Error('Catalog installation unavailable');
        if (clearPreviousSource && sourceBinding && sourceBinding.id !== sourceId) {
          if (!bridge.resetPluginSource) throw new Error('Source reset unavailable');
          await bridge.resetPluginSource(id, sourceBinding.id);
          setSourceBinding(null);
        }
        await bridge.installCatalogPlugin(id, entries.find((entry) => entry.id === id)?.selectionToken, sourceId, acceptedSourceId);
        window.dispatchEvent(new Event('huntian:plugin-packages-changed'));
      } catch (cause) { if (mounted.current) setInstallError({ id, message: String(cause) }); }
      finally { installing.current = false; if (mounted.current) setBusy(false); }
    },
  };
}
