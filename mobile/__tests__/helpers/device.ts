type Listener = (state: string) => void;

type Device = {
  storage: Map<string, string>;
  appState: string;
  listeners: Set<Listener>;
};

const globals = globalThis as typeof globalThis & { __device?: Device };
const device = (): Device =>
  (globals.__device ??= { storage: new Map(), appState: 'active', listeners: new Set() });

export function resetDevice(): void {
  device().storage.clear();
  device().listeners.clear();
  device().appState = 'active';
}

export const storage = () => device().storage;

export const secureStore = {
  getItemAsync: async (key: string) => device().storage.get(key) ?? null,
  setItemAsync: async (key: string, value: string) => {
    device().storage.set(key, value);
  },
  deleteItemAsync: async (key: string) => {
    device().storage.delete(key);
  },
};

export const appState = {
  get currentState() {
    return device().appState;
  },
  addEventListener: (_type: string, listener: Listener) => {
    device().listeners.add(listener);
    return { remove: () => device().listeners.delete(listener) };
  },
};

export function setAppState(next: 'active' | 'background' | 'inactive'): void {
  device().appState = next;
  [...device().listeners].forEach((listener) => listener(next));
}

/** What a previous run of the app left behind. */
export function storeTokens(accessToken: string, refreshToken: string): void {
  device().storage.set('tiltguard.accessToken', accessToken);
  device().storage.set('tiltguard.refreshToken', refreshToken);
}

export const storedRefreshToken = () => device().storage.get('tiltguard.refreshToken') ?? null;
