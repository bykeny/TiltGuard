/**
 * Settings (§7): the account, its plan and sign-out.
 */
import { router } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useMemo, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { AmbientGlow, ErrorBanner, PrimaryButton } from '@/components/ui';
import type { PremiumStatus } from '@/src/api/entitlements';
import { readIdentity } from '@/src/api/jwt';
import { PAYMENTS_ENABLED } from '@/src/features';
import { useAuthStore } from '@/src/stores/authStore';
import { useEntitlementStore } from '@/src/stores/entitlementStore';

/** An expired subscription is a free account again. */
const PLAN_LABELS: Record<PremiumStatus, string> = {
  free: 'Free',
  premium: 'Pro',
  grace_period: 'Grace Period',
  expired: 'Free',
};

export default function SettingsScreen() {
  const insets = useSafeAreaInsets();

  const accessToken = useAuthStore((state) => state.accessToken);
  const logout = useAuthStore((state) => state.logout);
  const identity = useMemo(() => readIdentity(accessToken), [accessToken]);

  const premiumStatus = useEntitlementStore((state) => state.premiumStatus);
  const isPremium = useEntitlementStore((state) => state.isPremium);
  const isLoading = useEntitlementStore((state) => state.isLoading);
  const lastSyncedAt = useEntitlementStore((state) => state.lastSyncedAt);
  const fetchEntitlements = useEntitlementStore((state) => state.fetchEntitlements);

  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const handleRefresh = async () => {
    setErrorMessage(null);
    const before = useEntitlementStore.getState().lastSyncedAt;
    await fetchEntitlements();
    // The store keeps the last known plan on failure, so an unmoved sync time
    // is how a failure shows.
    if (useEntitlementStore.getState().lastSyncedAt === before) {
      setErrorMessage('Could not check your plan. Check your connection and try again.');
    }
  };

  return (
    <View className="flex-1 bg-slate-950">
      <StatusBar style="light" />
      <AmbientGlow />

      <ScrollView
        className="flex-1"
        contentContainerStyle={{
          paddingTop: insets.top + 24,
          paddingBottom: insets.bottom + 32,
          paddingHorizontal: 24,
        }}
        showsVerticalScrollIndicator={false}>
        <Text className="text-3xl font-bold tracking-tight text-white">Settings</Text>

        <View className="mt-6 rounded-3xl border border-white/5 bg-slate-900/50 p-5">
          <Text className="text-xs font-medium uppercase tracking-widest text-slate-500">
            Account
          </Text>
          <Text className="mt-2 text-lg font-semibold text-slate-100" numberOfLines={1}>
            {identity.email ?? 'Player'}
          </Text>
        </View>

        <View className="mt-4 rounded-3xl border border-white/5 bg-slate-900/50 p-5">
          <Text className="text-xs font-medium uppercase tracking-widest text-slate-500">
            Plan
          </Text>
          <Text className="mt-2 text-lg font-semibold text-slate-100">
            {PLAN_LABELS[premiumStatus]}
          </Text>
          <Text className="mb-4 mt-1 text-xs text-slate-500">
            {lastSyncedAt
              ? `Last checked ${new Date(lastSyncedAt).toLocaleTimeString()}`
              : 'Not checked with the server yet'}
          </Text>

          <ErrorBanner message={errorMessage} />
          <PrimaryButton
            label="Refresh status"
            tone="ghost"
            onPress={() => void handleRefresh()}
            busy={isLoading}
          />
          {PAYMENTS_ENABLED && !isPremium ? (
            <View className="mt-3">
              <PrimaryButton label="Upgrade to Pro" onPress={() => router.push('/paywall')} />
            </View>
          ) : null}
        </View>

        <View className="mt-8">
          <PrimaryButton
            label="Sign Out"
            tone="danger"
            onPress={() => {
              // The root layout resets session state off the auth flip.
              void logout();
            }}
          />
        </View>
      </ScrollView>
    </View>
  );
}
