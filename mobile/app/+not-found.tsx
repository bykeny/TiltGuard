import { router, Stack } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { Text, View } from 'react-native';

import { AmbientGlow, BrandMark, PrimaryButton } from '@/components/ui';
import { useAuthStore } from '@/src/stores/authStore';

export default function NotFoundScreen() {
  const isAuthenticated = useAuthStore((state) => state.isAuthenticated);

  return (
    <>
      <Stack.Screen options={{ title: 'Not found' }} />
      <View className="flex-1 items-center justify-center bg-slate-950 px-6">
        <StatusBar style="light" />
        <AmbientGlow />

        <BrandMark />
        <Text className="mb-8 mt-6 text-center text-xl font-bold tracking-tight text-white">
          This screen doesn&apos;t exist.
        </Text>

        <View className="self-stretch">
          {/* The dashboard is guarded, so a signed-out user goes to login. */}
          <PrimaryButton
            label="Go to home screen"
            onPress={() => router.replace(isAuthenticated ? '/' : '/login')}
          />
        </View>
      </View>
    </>
  );
}
