import { Stack } from 'expo-router';

/**
 * Session stack (§7).
 *
 * `cooldown` is deliberately non-dismissable: no header and no swipe-back here,
 * while the parent layout blocks the Android back button and its own swipe. The
 * only way out is the server releasing the lock.
 */
export default function SessionLayout() {
  return (
    <Stack
      screenOptions={{
        headerShown: false,
        contentStyle: { backgroundColor: '#020617' },
      }}>
      <Stack.Screen name="active" />
      <Stack.Screen
        name="cooldown"
        options={{
          gestureEnabled: false,
          animation: 'fade',
        }}
      />
      <Stack.Screen name="summary" />
    </Stack>
  );
}
