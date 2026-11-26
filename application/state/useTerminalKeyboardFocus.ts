import { useEffect } from "react";
import { huntianBridge } from "../../infrastructure/services/huntianBridge";
import { installTerminalKeyboardFocusTracking } from "./terminalKeyboardFocus";

export function useTerminalKeyboardFocus(enabled = true): void {
  useEffect(() => {
    if (!enabled) return undefined;
    const bridge = huntianBridge.get();
    if (!bridge?.setTerminalKeyboardFocus) return undefined;

    let lastPublished: boolean | undefined;
    const publish = (focused: boolean) => {
      if (focused === lastPublished) return;
      lastPublished = focused;
      try {
        bridge.setTerminalKeyboardFocus?.(focused);
      } catch {
        // Browser preview or a disposed Electron bridge.
      }
    };

    const cleanupTracking = installTerminalKeyboardFocusTracking(
      document,
      window,
      publish,
    );

    return () => {
      cleanupTracking();
      publish(false);
    };
  }, [enabled]);
}
