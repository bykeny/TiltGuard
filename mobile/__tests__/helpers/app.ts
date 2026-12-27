/**
 * A freshly started app: new module instances, the same phone. The stores keep
 * state in module variables, so this is what a cold start looks like.
 */
export function startApp() {
  jest.resetModules();
  return {
    auth: (require('@/src/stores/authStore') as typeof import('@/src/stores/authStore')).useAuthStore,
    session: (require('@/src/stores/sessionStore') as typeof import('@/src/stores/sessionStore'))
      .useSessionStore,
    api: require('@/src/api/client') as typeof import('@/src/api/client'),
    hub: require('@/src/realtime/tiltHub') as typeof import('@/src/realtime/tiltHub'),
  };
}
