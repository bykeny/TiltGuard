/**
 * What to do during a cooldown, per strategy (§5.4).
 *
 * Breathing loops one exercise for the whole lock. Stretching and hydration walk
 * through a list, spread evenly over the lock's real duration, so a 3-minute
 * cooldown and a 15-minute one both reach the last step.
 */
import { useEffect, useState } from 'react';
import { Text, View } from 'react-native';
import Animated, {
  Easing,
  useAnimatedStyle,
  useSharedValue,
  withRepeat,
  withSequence,
  withTiming,
} from 'react-native-reanimated';

import type { StrategyType } from '@/src/api/sessions';

/** Box breathing: 4s inhale, 4s hold, 4s exhale, 4s hold. */
const PHASE_MS = 4000;

const PHASES = [
  { label: 'Breathe in', hint: 'Fill your lungs' },
  { label: 'Hold', hint: 'Stay with it' },
  { label: 'Breathe out', hint: 'Let it go' },
  { label: 'Hold', hint: 'Empty and still' },
] as const;

const RESTING_SCALE = 0.62;

function BreathingGuide() {
  const [phaseIndex, setPhaseIndex] = useState(0);
  const scale = useSharedValue(RESTING_SCALE);

  // The label and the circle start together and step at the same rate.
  useEffect(() => {
    const interval = setInterval(
      () => setPhaseIndex((index) => (index + 1) % PHASES.length),
      PHASE_MS
    );

    const easing = Easing.inOut(Easing.ease);
    scale.value = withRepeat(
      withSequence(
        withTiming(1, { duration: PHASE_MS, easing }),
        withTiming(1, { duration: PHASE_MS }),
        withTiming(RESTING_SCALE, { duration: PHASE_MS, easing }),
        withTiming(RESTING_SCALE, { duration: PHASE_MS })
      ),
      -1,
      false
    );
    return () => clearInterval(interval);
  }, [scale]);

  const circleStyle = useAnimatedStyle(() => ({
    position: 'absolute' as const,
    transform: [{ scale: scale.value }],
  }));

  const glowStyle = useAnimatedStyle(() => ({
    opacity: 0.25 + ((scale.value - RESTING_SCALE) / (1 - RESTING_SCALE)) * 0.35,
    transform: [{ scale: scale.value * 1.18 }],
  }));

  const phase = PHASES[phaseIndex];

  return (
    <View className="items-center">
      <View className="h-64 w-64 items-center justify-center">
        <Animated.View style={glowStyle}>
          <View className="h-56 w-56 rounded-full bg-red-500/20" />
        </Animated.View>

        <Animated.View style={circleStyle}>
          <View className="h-48 w-48 items-center justify-center rounded-full border-2 border-red-400/50 bg-red-500/10">
            <Text className="text-xl font-semibold tracking-tight text-red-100">
              {phase.label}
            </Text>
            <Text className="mt-1.5 text-xs uppercase tracking-widest text-red-300/60">
              {phase.hint}
            </Text>
          </View>
        </Animated.View>
      </View>

      <Text className="mt-4 text-xs uppercase tracking-[0.2em] text-slate-500">
        Box breathing · 4-4-4-4
      </Text>
    </View>
  );
}

type Step = { title: string; detail: string };

const STEP_GUIDES: Record<Exclude<StrategyType, 'breathing'>, { name: string; steps: Step[] }> = {
  stretching: {
    name: 'Desk reset · stretch',
    steps: [
      { title: 'Stand up', detail: 'Hands off the mouse. Shake out both arms.' },
      { title: 'Neck', detail: 'Ear to shoulder, slowly. Hold each side.' },
      { title: 'Shoulders', detail: 'Roll them back, then squeeze the blades together.' },
      { title: 'Wrists', detail: 'Arm straight, pull the fingers back, then down.' },
      { title: 'Back', detail: 'Reach for the ceiling, then fold towards the floor.' },
    ],
  },
  hydration: {
    name: 'Step away · hydrate',
    steps: [
      { title: 'Leave the desk', detail: 'Walk to the kitchen. Leave the phone if you can.' },
      { title: 'Pour a full glass', detail: 'Water, not another energy drink.' },
      { title: 'Drink it slowly', detail: 'Small sips. No replays, no scoreboard.' },
      { title: 'Look far away', detail: 'Out of a window, to rest your eyes.' },
    ],
  },
};

function StepGuide({ name, steps, progress }: { name: string; steps: Step[]; progress: number }) {
  const current = Math.min(steps.length - 1, Math.floor(progress * steps.length));

  return (
    <View className="w-full">
      <Text className="mb-4 text-center text-xs uppercase tracking-[0.2em] text-slate-500">
        {name}
      </Text>

      {steps.map((step, index) => {
        const isCurrent = index === current;
        const isDone = index < current;
        return (
          <View
            key={step.title}
            className={`mb-2 flex-row items-center gap-4 rounded-2xl border px-4 py-3 ${
              isCurrent ? 'border-red-400/50 bg-red-500/10' : 'border-white/5 bg-slate-900/40'
            }`}>
            <Text
              className={`w-5 text-center text-base font-bold ${
                isCurrent ? 'text-red-200' : 'text-slate-600'
              }`}>
              {isDone ? '✓' : index + 1}
            </Text>
            <View className="flex-1">
              <Text
                className={`text-base font-semibold ${
                  isCurrent ? 'text-red-100' : 'text-slate-500'
                }`}>
                {step.title}
              </Text>
              {isCurrent ? (
                <Text className="mt-0.5 text-sm leading-5 text-slate-300">{step.detail}</Text>
              ) : null}
            </View>
          </View>
        );
      })}
    </View>
  );
}

/** `progress` is the elapsed share of the lock, 0 to 1. */
export function CooldownGuide({
  strategyType,
  progress,
}: {
  strategyType: StrategyType;
  progress: number;
}) {
  return strategyType === 'breathing' ? (
    <BreathingGuide />
  ) : (
    <StepGuide {...STEP_GUIDES[strategyType]} progress={progress} />
  );
}
