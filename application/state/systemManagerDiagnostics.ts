import { huntianBridge } from '../../infrastructure/services/huntianBridge';

export async function writeSystemManagerDiagnostic(
  message: string,
  extra?: Record<string, unknown>,
) {
  try {
    await huntianBridge.get()?.logDiagnostic?.({
      source: 'system-manager',
      message,
      extra,
    });
  } catch {
    // Diagnostics must never block the user action being diagnosed.
  }
}
