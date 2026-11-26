import { useCallback } from 'react';
import { huntianBridge } from '../../infrastructure/services/huntianBridge';
import type { TerminalPopupPayload } from '../../domain/systemManager/types';

export function useTerminalPopupWindow() {
  const close = useCallback(async () => {
    await huntianBridge.get()?.windowClose?.();
  }, []);

  const setWindowTitle = useCallback(async (title: string) => {
    await huntianBridge.get()?.setWindowTitle?.(title);
  }, []);

  const onPopupConfig = useCallback((cb: (payload: TerminalPopupPayload) => void) => {
    const bridge = huntianBridge.get();
    if (!bridge?.onTerminalPopupConfig) return () => {};
    return bridge.onTerminalPopupConfig(cb);
  }, []);

  const markAttachClosePrepared = useCallback(async (sessionId: string, authorization: string) => {
    return huntianBridge.get()?.markAttachPopupClosePrepared?.(sessionId, authorization);
  }, []);

  const onPrepareClose = useCallback((cb: (payload: { sessionId: string; authorization: string }) => void) => {
    return huntianBridge.get()?.onTerminalPopupPrepareClose?.(cb) ?? (() => {});
  }, []);

  return { close, setWindowTitle, onPopupConfig, markAttachClosePrepared, onPrepareClose };
}
