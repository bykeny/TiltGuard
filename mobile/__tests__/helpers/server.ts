/** A scripted TiltGuard API behind `fetch`. Routes are written without `/api/v1`. */

export type ServerRequest = {
  method: string;
  path: string;
  query: string;
  body: any;
  bearer: string | null;
};

export type Reply = { status: number; body?: unknown; headers?: Record<string, string> };

/** Thrown by a handler to lose the reply, as a dropped connection would. */
export const LOST = new TypeError('Network request failed');

type Handler = Reply | ((request: ServerRequest) => Reply | Promise<Reply>);

type State = {
  routes: Map<string, Handler>;
  requests: ServerRequest[];
  unhandled: string[];
  isOffline: boolean;
};

const globals = globalThis as typeof globalThis & { __server?: State };
const state = (): State =>
  (globals.__server ??= { routes: new Map(), requests: [], unhandled: [], isOffline: false });

export const ok = (body?: unknown): Reply => ({ status: 200, body });
export const noContent: Reply = { status: 204 };
export const failure = (status: number, code: string, details?: unknown): Reply => ({
  status,
  body: { error: { code, message: code, traceId: 'test', details } },
});

async function handle(url: string, init: RequestInit = {}): Promise<unknown> {
  const { pathname, search } = new URL(url);
  const headers = (init.headers ?? {}) as Record<string, string>;
  const request: ServerRequest = {
    method: init.method ?? 'GET',
    path: pathname.replace(/^\/api\/v1/, ''),
    query: search,
    body: typeof init.body === 'string' ? JSON.parse(init.body) : null,
    bearer: headers.Authorization?.replace(/^Bearer /, '') ?? null,
  };

  if (state().isOffline) {
    throw LOST;
  }
  state().requests.push(request);

  const route = `${request.method} ${request.path}`;
  const handler = state().routes.get(route);
  if (!handler) {
    state().unhandled.push(route);
    throw LOST;
  }

  const reply = typeof handler === 'function' ? await handler(request) : handler;
  const text = reply.body === undefined ? '' : JSON.stringify(reply.body);
  return {
    ok: reply.status >= 200 && reply.status < 300,
    status: reply.status,
    headers: { get: (name: string) => reply.headers?.[name] ?? null },
    text: async () => text,
  };
}

export const server = {
  on(route: string, handler: Handler): void {
    state().routes.set(route, handler);
  },

  /** Requests that reached the server, optionally for one route. */
  calls(route?: string): ServerRequest[] {
    const all = state().requests;
    return route ? all.filter((r) => `${r.method} ${r.path}` === route) : all;
  },

  get unhandled(): string[] {
    return state().unhandled;
  },

  goOffline(): void {
    state().isOffline = true;
  },

  goOnline(): void {
    state().isOffline = false;
  },

  reset(): void {
    Object.assign(state(), { routes: new Map(), requests: [], unhandled: [], isOffline: false });
    globalThis.fetch = jest.fn(handle) as unknown as typeof fetch;

    // What any signed-in launch asks for.
    server.on('GET /me/entitlements', ok({ premiumStatus: 'free', entitlements: [], features: {} }));
    server.on('GET /sessions/active', noContent);
    server.on('POST /auth/logout', noContent);
  },
};

/** A promise a test settles itself, to hold a request in flight. */
export function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}
