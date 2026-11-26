import { huntianBridge } from "./huntianBridge";

export const getCredentialProtectionAvailability = async (): Promise<boolean | null> => {
  const bridge = huntianBridge.get();
  if (!bridge?.credentialsAvailable) return null;

  try {
    return await bridge.credentialsAvailable();
  } catch {
    return null;
  }
};
