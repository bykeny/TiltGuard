import '../global.css';

import { DarkTheme, Stack, ThemeProvider } from 'expo-router';
import * as SplashScreen from 'expo-splash-screen';
import { StatusBar } from 'expo-status-bar';
import { useEffect } from 'react';
import 'react-native-reanimated';

import { BootSplash } from '@/components/BootSplash';
import { configurePurchases } from '@/src/purchases/purchases';
import { useSessionRecovery } from '@/src/realtime/useSessionRecovery';
import { useAuthStore } from '@/src/stores/authStore';

export {
  // Catch any errors thrown by the Layout component.
  ErrorBoundary,
} from 'expo-router';

export const unstable_settings = {
  // Unauthenticated is the safe resting state: when the guard removes the
  // `(app)` stack, the navigator falls back here rather than to a blank route.
  anchor: '(auth)',
};

// Keep the native splash up until the first screen is ready to replace it.
SplashScreen.preventAutoHideAsync();

export default function RootLayout() {
  const initializeAuth = useAuthStore((state) => state.initializeAuth);

  // Kick off token hydration as early as possible; it is idempotent across
  // remounts.
  useEffect(() => {
    // Must settle before `identifyUser` runs on hydration; both are idempotent
    // and neither throws, so ordering them here is enough.
    configurePurchases();
    void initializeAuth();
  }, [initializeAuth]);

  useEffect(() => {
    SplashScreen.hideAsync();
  }, []);

  return <RootLayoutNav />;
}

function RootLayoutNav() {
  const isLoading = useAuthStore((state) => state.isLoading);
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);

  useSessionRecovery();

  // Hold the navigator back until we know which side of the guard we are on;
  // mounting it early would flash `(auth)` at an already-signed-in user.
  if (isLoading) {
    return (
      <>
        <StatusBar style="light" />
        <BootSplash />
      </>
    );
  }

  return (
    <ThemeProvider value={DarkTheme}>
      <Stack screenOptions={{ headerShown: false }}>
        {/* Declarative route guards (Expo Router v6). Flipping
            `isAuthenticated` swaps which subtree exists, and the router
            redirects out of any screen that stops being reachable. */}
        <Stack.Protected guard={isAuthenticated}>
          <Stack.Screen name="(app)" options={{ headerShown: false }} />
        </Stack.Protected>

        <Stack.Protected guard={!isAuthenticated}>
          <Stack.Screen name="(auth)" options={{ headerShown: false }} />
        </Stack.Protected>
      </Stack>
    </ThemeProvider>
  );
}
