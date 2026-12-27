import { router, Stack, usePathname } from 'expo-router';
import { useEffect } from 'react';
import { BackHandler, View } from 'react-native';

import { ConnectionBanner } from '@/components/ConnectionBanner';
import { PAYMENTS_ENABLED } from '@/src/features';
import { useSessionStore } from '@/src/stores/sessionStore';

export const unstable_settings = {
  anchor: '(tabs)',
};

const COOLDOWN_PATH = '/session/cooldown';

/**
 * Authenticated shell (§7).
 *
 * A Stack, not the tab navigator itself: a bottom-tab navigator renders its tab
 * bar over every screen it owns, so hosting `session` there left the mandatory
 * cooldown with a live tab bar the user could tap to escape the lock. Pushing
 * the session and paywall flows onto a parent stack covers the tabs outright,
 * and it is also the only arrangement in which `presentation: 'modal'` means
 * anything — tab screens have no modal presentation.
 *
 * The lock is enforced here because here it covers every signed-in screen,
 * however the lock was learned of and wherever the user was at the time.
 */
export default function AppLayout() {
  const isLocked = useSessionStore((state) => state.sessionState === 'CooldownLocked');
  const pathname = usePathname();

  // Keyed on the path as well, so a deep link cannot leave the lock screen.
  useEffect(() => {
    if (isLocked && pathname !== COOLDOWN_PATH) {
      router.replace(COOLDOWN_PATH);
    }
  }, [isLocked, pathname]);

  useEffect(() => {
    if (!isLocked) {
      return;
    }
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => true);
    return () => subscription.remove();
  }, [isLocked]);

  return (
    <View className="flex-1 bg-slate-950">
      <Stack
        screenOptions={{
          headerShown: false,
          contentStyle: { backgroundColor: '#020617' },
        }}>
        <Stack.Screen name="(tabs)" />
        {/* `cooldown` disables its own swipe, but the whole session flow is one
            card in this stack and could still be swiped away from under it. */}
        <Stack.Screen name="session" options={{ gestureEnabled: !isLocked }} />
        {/* With payments off the route does not exist, deep links included. */}
        <Stack.Protected guard={PAYMENTS_ENABLED}>
          <Stack.Screen
            name="paywall"
            options={{
              presentation: 'modal',
              animation: 'slide_from_bottom',
            }}
          />
        </Stack.Protected>
      </Stack>
      <ConnectionBanner />
    </View>
  );
}
