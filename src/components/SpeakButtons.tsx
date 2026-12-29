'use client';

import {
  FEMALE_SLOW_VOICE,
  FEMALE_VOICE,
  MALE_SLOW_VOICE,
  MALE_VOICE,
  type Speaker,
} from '@/lib/languageTestClient';

// The speaker buttons beside every text the site can read aloud: a man and a woman at normal speed (outlined in
// green), and next to each the slow, deliberate one (outlined in orange). Everything the site says by itself uses the
// slow voices; only the green buttons speak at normal speed.
const BUTTONS: { voice: Speaker; symbol: string; label: string; outline: string }[] = [
  { voice: MALE_VOICE, symbol: '♂', label: 'Speak (male voice)', outline: 'border-green-500' },
  { voice: MALE_SLOW_VOICE, symbol: '♂', label: 'Speak slowly (male voice)', outline: 'border-orange-500' },
  { voice: FEMALE_VOICE, symbol: '♀', label: 'Speak (female voice)', outline: 'border-green-500' },
  { voice: FEMALE_SLOW_VOICE, symbol: '♀', label: 'Speak slowly (female voice)', outline: 'border-orange-500' },
];

export default function SpeakButtons({
  onSpeak,
  speaking,
  disabled,
  className = 'practice-btn',
}: {
  onSpeak: (voice: Speaker) => void;
  // The button whose audio is loading
  speaking: Speaker | null;
  disabled: boolean;
  className?: string;
}) {
  return (
    <div className="grid grid-cols-2 gap-3 w-fit flex-shrink-0 self-start">
      {BUTTONS.map(({ voice, symbol, label, outline }) => (
        <button
          key={voice}
          type="button"
          onClick={() => onSpeak(voice)}
          disabled={disabled || speaking === voice}
          aria-label={label}
          title={label}
          className={`${className} border-[3px] ${outline}`}
        >
          {speaking === voice ? (
            <span className="w-4 h-4 border-2 border-white border-t-transparent rounded-full animate-spin inline-block"></span>
          ) : (
            <span aria-hidden="true">🔊 {symbol}</span>
          )}
        </button>
      ))}
    </div>
  );
}
