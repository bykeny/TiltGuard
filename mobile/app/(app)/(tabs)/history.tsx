/**
 * Match history (§7).
 *
 * The server applies the free-tier limit; this screen only says so. The list is
 * reloaded from page one whenever the tab comes into view, so a match logged a
 * moment ago is there.
 */
import { router, useFocusEffect } from 'expo-router';
import { StatusBar } from 'expo-status-bar';
import { useCallback, useRef, useState } from 'react';
import { ActivityIndicator, FlatList, RefreshControl, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';

import { AmbientGlow, ErrorBanner, PrimaryButton } from '@/components/ui';
import { parseUtc } from '@/src/api/clock';
import { toErrorMessage } from '@/src/api/errors';
import { getMatchHistory, type MatchHistoryItem } from '@/src/api/history';
import { gameLabel } from '@/src/api/sessions';
import { PAYMENTS_ENABLED } from '@/src/features';

type History = {
  items: MatchHistoryItem[];
  page: number;
  hasMore: boolean;
  historyLimit: number | null;
};

function formatTimestamp(loggedAt: string): string {
  return new Date(parseUtc(loggedAt)).toLocaleString(undefined, {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
}

function MatchRow({ match }: { match: MatchHistoryItem }) {
  const isWin = match.matchOutcome === 'win';
  return (
    <View className="mb-3 rounded-3xl border border-white/5 bg-slate-900/50 p-5">
      <View className="flex-row items-center justify-between gap-3">
        <Text className="flex-1 text-base font-semibold text-slate-100" numberOfLines={1}>
          {gameLabel(match.gameType)}
        </Text>
        <View
          className={`rounded-full border px-3 py-1 ${
            isWin ? 'border-emerald-400/40 bg-emerald-500/10' : 'border-red-500/40 bg-red-500/10'
          }`}>
          <Text
            className={`text-[11px] font-bold uppercase tracking-wider ${
              isWin ? 'text-emerald-300' : 'text-red-300'
            }`}>
            {isWin ? 'Win' : 'Loss'}
          </Text>
        </View>
      </View>

      <View className="mt-4 flex-row justify-between">
        <View>
          <Text className="text-xs uppercase tracking-wider text-slate-600">Performance</Text>
          <Text className="mt-1 text-lg font-semibold text-slate-200">
            {Math.round(match.performanceScore)}
          </Text>
        </View>
        <View className="items-end">
          <Text className="text-xs uppercase tracking-wider text-slate-600">Tilt</Text>
          <Text
            accessibilityLabel={`Tilt ${match.preMatchTiltLevel} before, ${match.postMatchTiltLevel} after`}
            className="mt-1 text-lg font-semibold text-slate-200">
            {match.preMatchTiltLevel} → {match.postMatchTiltLevel}
          </Text>
        </View>
      </View>

      <Text className="mt-3 text-xs text-slate-500">{formatTimestamp(match.loggedAt)}</Text>
    </View>
  );
}

export default function HistoryScreen() {
  const insets = useSafeAreaInsets();

  const [history, setHistory] = useState<History | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [moreErrorMessage, setMoreErrorMessage] = useState<string | null>(null);
  const [isLoading, setLoading] = useState(true);
  const [isRefreshing, setRefreshing] = useState(false);
  const [isLoadingMore, setLoadingMore] = useState(false);

  /** A reload supersedes whatever is still on its way. */
  const requestId = useRef(0);

  const reload = useCallback(async () => {
    const id = ++requestId.current;
    setLoading(true);
    setLoadingMore(false);
    setMoreErrorMessage(null);

    try {
      const response = await getMatchHistory(1);
      if (id === requestId.current) {
        setHistory(response);
        setErrorMessage(null);
      }
    } catch (error) {
      if (id === requestId.current) {
        setErrorMessage(toErrorMessage(error));
      }
    } finally {
      if (id === requestId.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  useFocusEffect(
    useCallback(() => {
      void reload();
    }, [reload])
  );

  const handleRefresh = () => {
    setRefreshing(true);
    void reload();
  };

  const loadMore = async () => {
    if (!history) {
      return;
    }
    const id = ++requestId.current;
    setLoadingMore(true);
    setMoreErrorMessage(null);

    try {
      const response = await getMatchHistory(history.page + 1);
      if (id === requestId.current) {
        // A match logged since the last page shifts the rows down by one.
        const seen = new Set(history.items.map((match) => match.matchId));
        setHistory({
          ...response,
          items: [...history.items, ...response.items.filter((match) => !seen.has(match.matchId))],
        });
      }
    } catch (error) {
      if (id === requestId.current) {
        setMoreErrorMessage(toErrorMessage(error));
      }
    } finally {
      if (id === requestId.current) {
        setLoadingMore(false);
      }
    }
  };

  const limit = history?.historyLimit ?? null;

  const header = (
    <View className="mb-5">
      <Text className="text-3xl font-bold tracking-tight text-white">History</Text>

      {limit !== null ? (
        <View className="mt-4 rounded-2xl border border-white/10 bg-white/5 px-4 py-3">
          <Text className="text-sm leading-5 text-slate-400">
            The Free plan shows your last {limit} matches.
          </Text>
          {PAYMENTS_ENABLED ? (
            <View className="mt-3">
              <PrimaryButton
                label="Unlock full history"
                tone="ghost"
                onPress={() => router.push('/paywall')}
              />
            </View>
          ) : null}
        </View>
      ) : null}

      {/* A failed reload keeps the list already on screen. */}
      {history && errorMessage ? (
        <View className="mt-4">
          <ErrorBanner message={errorMessage} />
          <PrimaryButton label="Retry" tone="ghost" onPress={handleRefresh} busy={isLoading} />
        </View>
      ) : null}
    </View>
  );

  let empty;
  if (history) {
    empty = (
      <View className="items-center rounded-3xl border border-white/5 bg-slate-900/50 p-8">
        <Text className="text-base font-semibold text-slate-200">No matches yet</Text>
        <Text className="mt-2 text-center text-sm leading-5 text-slate-500">
          Start a session from the Dashboard and log a match. It will show up here.
        </Text>
      </View>
    );
  } else if (isLoading) {
    empty = (
      <View className="items-center py-16">
        <ActivityIndicator color="#34d399" />
        <Text className="mt-3 text-sm text-slate-500">Loading your matches…</Text>
      </View>
    );
  } else {
    empty = (
      <View>
        <ErrorBanner message={errorMessage} />
        <PrimaryButton label="Retry" onPress={() => void reload()} />
      </View>
    );
  }

  return (
    <View className="flex-1 bg-slate-950">
      <StatusBar style="light" />
      <AmbientGlow />

      <FlatList
        data={history?.items ?? []}
        keyExtractor={(match) => match.matchId}
        renderItem={({ item }) => <MatchRow match={item} />}
        ListHeaderComponent={header}
        ListEmptyComponent={empty}
        ListFooterComponent={
          history?.hasMore ? (
            <View className="mt-2">
              <ErrorBanner message={moreErrorMessage} />
              <PrimaryButton
                label={moreErrorMessage ? 'Retry' : 'Load more'}
                tone="ghost"
                onPress={() => void loadMore()}
                busy={isLoadingMore}
                disabled={isLoading}
              />
            </View>
          ) : null
        }
        refreshControl={
          <RefreshControl
            refreshing={isRefreshing}
            onRefresh={handleRefresh}
            tintColor="#34d399"
            colors={['#34d399']}
            progressBackgroundColor="#0f172a"
            progressViewOffset={insets.top}
          />
        }
        contentContainerStyle={{
          paddingTop: insets.top + 24,
          paddingBottom: insets.bottom + 32,
          paddingHorizontal: 24,
        }}
        showsVerticalScrollIndicator={false}
      />
    </View>
  );
}
