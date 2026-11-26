import { useCallback } from "react";
import { huntianBridge } from "../../infrastructure/services/huntianBridge";

export const useKnownHostsBackend = () => {
  const readKnownHosts = useCallback(async () => {
    const bridge = huntianBridge.get();
    return bridge?.readKnownHosts?.();
  }, []);

  return { readKnownHosts };
};

