export class BridgeUnavailableError extends Error {
  constructor(message = "Huntian bridge unavailable") {
    super(message);
    this.name = "BridgeUnavailableError";
  }
}

export const huntianBridge = {
  get(): HuntianBridge | undefined {
    return typeof window !== 'undefined' ? window.huntian : undefined;
  },

  require(): HuntianBridge {
    const bridge = window.huntian;
    if (!bridge) throw new BridgeUnavailableError();
    return bridge;
  },
};
