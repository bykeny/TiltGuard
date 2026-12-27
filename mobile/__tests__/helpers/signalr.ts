/** Stands in for `@microsoft/signalr`: connections a test can push to and drop. */

export const HubConnectionState = {
  Disconnected: 'Disconnected',
  Connecting: 'Connecting',
  Connected: 'Connected',
  Reconnecting: 'Reconnecting',
} as const;

export const LogLevel = { Warning: 3, Error: 4 } as const;

type Options = { accessTokenFactory: () => Promise<string> };
type Hub = {
  connections: FakeConnection[];
  invocations: unknown[][];
  onInvoke: (method: string, ...args: unknown[]) => unknown;
};

const globals = globalThis as typeof globalThis & { __hub?: Hub };
export const hub = (): Hub =>
  (globals.__hub ??= { connections: [], invocations: [], onInvoke: () => undefined });

export function resetHub(): void {
  Object.assign(hub(), { connections: [], invocations: [], onInvoke: () => undefined });
}

class FakeConnection {
  state: string = HubConnectionState.Disconnected;
  /** The token this connection negotiated with. */
  token: string | null = null;

  private handlers = new Map<string, (payload: unknown) => void>();
  private reconnecting = () => {};
  private reconnected = () => {};
  private closed = () => {};

  constructor(private readonly options: Options) {}

  async start(): Promise<void> {
    this.state = HubConnectionState.Connecting;
    this.token = await this.options.accessTokenFactory();
    this.state = HubConnectionState.Connected;
  }

  async stop(): Promise<void> {
    this.state = HubConnectionState.Disconnected;
  }

  async invoke(method: string, ...args: unknown[]): Promise<unknown> {
    hub().invocations.push([method, ...args]);
    return hub().onInvoke(method, ...args);
  }

  on(event: string, handler: (payload: unknown) => void): void {
    this.handlers.set(event, handler);
  }

  onreconnecting(callback: () => void): void {
    this.reconnecting = callback;
  }

  onreconnected(callback: () => void): void {
    this.reconnected = callback;
  }

  onclose(callback: () => void): void {
    this.closed = callback;
  }

  // ---- driven by tests ----

  push(event: string, payload: unknown): void {
    this.handlers.get(event)?.(payload);
  }

  drop(): void {
    this.state = HubConnectionState.Reconnecting;
    this.reconnecting();
  }

  recover(): void {
    this.state = HubConnectionState.Connected;
    this.reconnected();
  }
}

export class HubConnectionBuilder {
  private options!: Options;

  withUrl(_url: string, options: Options): this {
    this.options = options;
    return this;
  }

  withAutomaticReconnect(): this {
    return this;
  }

  configureLogging(): this {
    return this;
  }

  build(): FakeConnection {
    const connection = new FakeConnection(this.options);
    hub().connections.push(connection);
    return connection;
  }
}
