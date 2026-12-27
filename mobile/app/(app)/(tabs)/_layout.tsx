import { Ionicons, type IoniconsIconName } from '@react-native-vector-icons/ionicons';
import { Tabs } from 'expo-router';
import type { ColorValue } from 'react-native';

/** Filled when selected, outlined otherwise. */
function tabIcon(active: IoniconsIconName, inactive: IoniconsIconName) {
  return function TabIcon({
    color,
    size,
    focused,
  }: {
    color: ColorValue;
    size: number;
    focused: boolean;
  }) {
    return <Ionicons name={focused ? active : inactive} color={color} size={size} />;
  };
}

/**
 * Tab bar (§7). Auth protection lives in the root layout's `Stack.Protected`
 * guard, and the full-screen flows (session, paywall) sit in the parent stack,
 * so this layout only owns the three browsable tabs.
 */
export default function AppTabsLayout() {
  return (
    <Tabs
      screenOptions={{
        headerShown: false,
        tabBarStyle: {
          backgroundColor: '#020617',
          borderTopColor: 'rgba(255,255,255,0.06)',
        },
        tabBarActiveTintColor: '#34d399',
        tabBarInactiveTintColor: '#64748b',
        sceneStyle: { backgroundColor: '#020617' },
      }}>
      <Tabs.Screen
        name="index"
        options={{ title: 'Dashboard', tabBarIcon: tabIcon('speedometer', 'speedometer-outline') }}
      />
      <Tabs.Screen
        name="history"
        options={{ title: 'History', tabBarIcon: tabIcon('time', 'time-outline') }}
      />
      <Tabs.Screen
        name="settings"
        options={{ title: 'Settings', tabBarIcon: tabIcon('settings', 'settings-outline') }}
      />
    </Tabs>
  );
}
