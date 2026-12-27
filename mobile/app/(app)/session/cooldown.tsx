/**
 * Mandatory cooldown lockdown (§5.4, §7).
 *
 * The user can confirm from 80% of the duration on. Without a confirmation the
 * server releases the lock itself, a grace period after 100%, and records it as
 * not completed. Either way it is the server that unlocks: this screen shows the
 * store's lock and leaves when that is gone.
 *
 * Leaving early is blocked in `app/(app)/_layout.tsx`.
 */
import { router } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useEffect, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { CooldownGuide } from '@/components/CooldownGuide';
import { ErrorBanner, PrimaryButton } from '@/components/ui';
import { parseUtc, serverNow } from '@/src/api/clock';
import { tiltHub, type ConfirmOutcome } from '@/src/realtime/tiltHub';
import { useSessionStore, type CooldownLock } from '@/src/stores/sessionStore';

const CONFIRM_ERRORS: Record<Exclude<ConfirmOutcome, 'released'>, string> = {
  notReady: 'Almost there. The server says it is slightly too early, so try again in a moment.',
  notFound: 'The server has no record of this lock. Checking where things stand…',
  failed: 'Could not reach the server. Check your connection and try again.',
};

function formatCountdown(remainingMs: number): string {
  const totalSeconds = Math.max(0, Math.ceil(remainingMs / 1000));
  const minutes = Math.floor(totalSeconds / 60);
  const seconds = totalSeconds % 60;
  return `${minutes.toString().padStart(2, '0')}:${seconds.toString().padStart(2, '0')}`;
}

function formatLength(durationMs: number): string {
  const seconds = Math.round(durationMs / 1000);
  if (seconds % 60 !== 0) {
    return `${seconds} seconds`;
  }
  return seconds === 60 ? '1 minute' : `${seconds / 60} minutes`;
}

function LockedView({ lock }: { lock: CooldownLock }) {
  const insets = useSafeAreaInsets();
  const [now, setNow] = useState(serverNow);
  const [isConfirming, setConfirming] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  useEffect(() => {
    const interval = setInterval(() => setNow(serverNow()), 250);
    return () => clearInterval(interval);
  }, []);

  // Always measured against absolute times, so a suspended or restarted app
  // resumes at the right point.
  const startedAt = parseUtc(lock.startedAtUtc);
  const unlockAt = parseUtc(lock.unlockAtUtc);
  const expiresAt = parseUtc(lock.lockExpiresAtUtc);
  const autoReleaseAt = parseUtc(lock.autoReleaseAtUtc);
  const durationMs = Math.max(1, lock.durationSeconds * 1000);

  const toShare = (instant: number) => Math.min(1, Math.max(0, (instant - startedAt) / durationMs));
  const progress = toShare(now);

  const canConfirm = now >= unlockAt;
  const isTimeServed = now >= expiresAt;
  const graceLength = formatLength(autoReleaseAt - expiresAt);

  const handleConfirm = async () => {
    setErrorMessage(null);
    setConfirming(true);
    const outcome = await tiltHub.confirmCooldownCompliance(lock.cooldownId);
    setConfirming(false);
    if (outcome !== 'released') {
      setErrorMessage(CONFIRM_ERRORS[outcome]);
    }
  };

  let explanation: string;
  if (now >= autoReleaseAt) {
    explanation = 'Waiting for the server to release the lock. This takes a few seconds.';
  } else if (isTimeServed) {
    explanation =
      `Time served. Confirm in the next ${formatCountdown(autoReleaseAt - now)} to count this ` +
      'cooldown as completed. After that the lock opens by itself and counts as not completed.';
  } else {
    explanation =
      'Matches stay blocked until you confirm. If you do not, the lock opens by itself ' +
      `${graceLength} after the timer ends, and counts as not completed.`;
  }

  return (
    <ScrollView
      className="flex-1"
      contentContainerStyle={{
        flexGrow: 1,
        paddingTop: insets.top + 32,
        paddingBottom: insets.bottom + 24,
        paddingHorizontal: 24,
      }}
      showsVerticalScrollIndicator={false}>
      <View className="flex-row items-center gap-2 self-center rounded-full border border-red-500/40 bg-red-500/10 px-4 py-2">
        <View className="h-2 w-2 rounded-full bg-red-400" />
        <Text className="text-xs font-bold uppercase tracking-[0.2em] text-red-300">
          Cooldown locked
        </Text>
      </View>

      <Text className="mt-6 text-center text-2xl font-bold leading-8 tracking-tight text-white">
        {lock.coachMessage}
      </Text>

      <View className="my-auto py-6">
        <CooldownGuide strategyType={lock.strategyType} progress={progress} />
      </View>

      <Text className="text-center font-mono text-6xl font-bold tabular-nums tracking-tight text-white">
        {formatCountdown(expiresAt - now)}
      </Text>

      <View
        className="mt-4 h-1.5 w-full overflow-hidden rounded-full bg-slate-800"
        accessibilityRole="progressbar"
        accessibilityValue={{ min: 0, max: 100, now: Math.round(progress * 100) }}>
        <View className="h-full rounded-full bg-red-500" style={{ width: `${progress * 100}%` }} />
        {/* Where confirming becomes possible. */}
        <View
          className="absolute h-full w-0.5 bg-slate-300"
          style={{ left: `${toShare(unlockAt) * 100}%` }}
        />
      </View>

      <Text className="mb-5 mt-4 text-center text-sm leading-5 text-slate-400">{explanation}</Text>

      <ErrorBanner message={errorMessage} />
      <PrimaryButton
        label={
          canConfirm
            ? 'I finished my cooldown'
            : `Confirm available in ${formatCountdown(unlockAt - now)}`
        }
        onPress={handleConfirm}
        disabled={!canConfirm}
        busy={isConfirming}
      />
    </ScrollView>
  );
}

export default function CooldownScreen() {
  const lock = useSessionStore((state) => state.cooldownLock);
  const activeSessionId = useSessionStore((state) => state.activeSessionId);

  useEffect(() => {
    if (!lock) {
      router.replace(activeSessionId ? '/session/active' : '/');
    }
  }, [lock, activeSessionId]);

  return (
    <View className="flex-1 bg-slate-950">
      <StatusBar style="light" />

      {/* High-intensity red wash behind the lockdown. */}
      <View className="absolute -top-32 left-1/2 h-96 w-96 -translate-x-1/2 rounded-full bg-red-600/15" />
      <View className="absolute bottom-[-120px] left-1/2 h-80 w-80 -translate-x-1/2 rounded-full bg-red-500/5" />

      {/* Keyed, so an error about one lock never shows under the next. */}
      {lock ? <LockedView key={lock.cooldownId} lock={lock} /> : null}
    </View>
  );
}
