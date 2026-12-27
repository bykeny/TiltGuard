/**
 * End-of-session summary (§3.5).
 *
 * The counts are the server's, handed over as route params by the live session
 * screen. The game and start time come from the session it just ended, and the
 * end time from the server, which together give the duration.
 */
import { Redirect, router, useLocalSearchParams } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { ScrollView, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { AmbientGlow, PrimaryButton } from '@/components/ui';
import { formatElapsed, parseUtc } from '@/src/api/clock';
import { gameLabel } from '@/src/api/sessions';

const NUMBER_KEYS = [
  'matchesPlayed',
  'wins',
  'losses',
  'avgPerformanceScore',
  'peakTiltLevel',
  'cooldownsTriggered',
  'cooldownsComplied',
] as const;

export type SummaryParams = Record<
  (typeof NUMBER_KEYS)[number] | 'gameType' | 'startedAt' | 'endTime',
  string
>;

function Stat({ label, value }: { label: string; value: string }) {
  return (
    <View className="flex-row items-center justify-between py-3">
      <Text className="text-sm text-slate-400">{label}</Text>
      <Text className="text-lg font-semibold text-slate-100">{value}</Text>
    </View>
  );
}

export default function SessionSummaryScreen() {
  const insets = useSafeAreaInsets();
  const params = useLocalSearchParams<SummaryParams>();

  // A deep link, or a reload that dropped the params: there is nothing to show.
  const isComplete = NUMBER_KEYS.every((key) => Number.isFinite(Number(params[key] || NaN)));
  if (!isComplete) {
    return <Redirect href="/" />;
  }

  const hasMatches = Number(params.matchesPlayed) > 0;
  const duration = formatElapsed(
    parseUtc(params.endTime ?? '') - parseUtc(params.startedAt ?? '')
  );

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
        <Text className="text-xs font-medium uppercase tracking-widest text-slate-500">
          Session complete
        </Text>
        <Text className="mt-1.5 text-3xl font-bold tracking-tight text-white">
          {gameLabel(params.gameType || null)}
        </Text>

        <View className="mt-8 rounded-3xl border border-white/5 bg-slate-900/50 px-5 py-2">
          <Stat label="Duration" value={duration} />
          <Stat label="Matches played" value={params.matchesPlayed} />
          <Stat label="Wins / losses" value={`${params.wins} / ${params.losses}`} />
        </View>

        <View className="mt-4 rounded-3xl border border-white/5 bg-slate-900/50 px-5 py-2">
          <Stat label="Peak tilt" value={hasMatches ? `${params.peakTiltLevel} / 5` : '—'} />
          <Stat
            label="Average performance"
            value={hasMatches ? String(Math.round(Number(params.avgPerformanceScore))) : '—'}
          />
          <Stat label="Cooldowns triggered" value={params.cooldownsTriggered} />
          <Stat label="Cooldowns completed" value={params.cooldownsComplied} />
        </View>

        <View className="mt-8">
          <PrimaryButton label="Back to Dashboard" onPress={() => router.dismissTo('/')} />
        </View>
      </ScrollView>
    </View>
  );
}
