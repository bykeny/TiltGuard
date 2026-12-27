/**
 * Replaces the device: secure storage, app lifecycle, billing, the network and
 * the SignalR client. Everything from the API client up is the real code.
 *
 * The fakes keep their state on `globalThis`, so it survives
 * `jest.resetModules()` the way a phone's storage survives an app restart.
 */
import { resetDevice } from './device';
import { resetHub } from './signalr';
import { server } from './server';

jest.mock('expo-secure-store', () => require('./device').secureStore);
jest.mock('react-native/Libraries/AppState/AppState', () => ({
  __esModule: true,
  default: require('./device').appState,
}));
jest.mock('@microsoft/signalr', () => require('./signalr'));
jest.mock('react-native-purchases', () => ({
  __esModule: true,
  default: { configure: jest.fn(), logIn: jest.fn(), logOut: jest.fn() },
  PACKAGE_TYPE: {},
}));
// Animations run on a native thread; the libraries ship these stand-ins.
jest.mock('react-native-worklets', () => require('react-native-worklets/src/mock'));
jest.mock('react-native-reanimated', () => require('react-native-reanimated/mock'));
jest.mock('react-native-safe-area-context', () =>
  require('react-native-safe-area-context/jest/mock').default
);

beforeEach(() => {
  resetDevice();
  resetHub();
  server.reset();
  // The app warns about every failure it recovers from, and these tests cause many.
  jest.spyOn(console, 'warn').mockImplementation(() => {});
});

afterEach(() => {
  // A request nobody scripted would otherwise look like a network failure.
  expect(server.unhandled).toEqual([]);
});
