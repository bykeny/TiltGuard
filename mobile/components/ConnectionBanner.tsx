/**
 * Shown while the user is signed in on an expired token that cannot be refreshed
 * yet. It floats in the strip of padding every screen leaves under the status
 * bar and ignores touches, so it never moves or blocks anything.
 */
import { ActivityIndicator, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { useAuthStore, type ConnectionIssue } from '@/src/stores/authStore';

const LABELS: Record<ConnectionIssue, string> = {
  offline: 'Offline · reconnecting',
  unavailable: 'Server unavailable · retrying',
};

export function ConnectionBanner() {
  const insets = useSafeAreaInsets();
  const issue = useAuthStore((state) => state.connectionIssue);

  if (!issue) {
    return null;
  }

  return (
    <View
      pointerEvents="none"
      accessibilityRole="alert"
      accessibilityLiveRegion="polite"
      className="absolute left-0 right-0 items-center"
      style={{ top: insets.top + 1 }}>
      <View className="h-[22px] flex-row items-center gap-2 rounded-full border border-amber-400/30 bg-slate-900 px-3">
        <ActivityIndicator size={10} color="#fbbf24" />
        <Text className="text-[11px] font-semibold text-amber-300">{LABELS[issue]}</Text>
      </View>
    </View>
  );
}
