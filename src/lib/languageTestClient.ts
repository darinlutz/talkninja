// Client-side helpers for the Language test/training tabs: synthesized
// chime/error sounds (so no audio files are needed), text-to-speech
// playback, the Difficulty scale and fetching practice items. Browser-only.

import type { Language } from '@/lib/translate';
import type { WordCategory } from '@/lib/language';
import type { AlignedSegment } from '@/lib/wordAlignment';
import { MAX_BELT_LEVEL, type LanguageActivity, type LanguageProgress, type RecordedActivity } from '@/lib/languageLevels';
import { isAdmin } from '@/lib/roles';
import { isLanguage } from '@/lib/languages';
import { LANGUAGES } from '@/lib/languages';
import { reportRateLimit } from '@/lib/rateLimitClient';

export const TEST_LANGUAGES: readonly Language[] = LANGUAGES;

export const WORD_CATEGORIES: { value: WordCategory; label: string }[] = [
  { value: 'activities', label: 'Activities' },
  { value: 'adjectives', label: 'Adjectives' },
  { value: 'classifiers', label: 'Classifiers' },
  { value: 'clothing', label: 'Clothing' },
  { value: 'colors', label: 'Colors' },
  { value: 'conjunctionsPrepositions', label: 'Conjunctions & Prepositions' },
  { value: 'focus', label: 'Focus' },
  { value: 'foodDrink', label: 'Food & Drink' },
  { value: 'houseHome', label: 'House & Home' },
  { value: 'numbers', label: 'Numbers & Money' },
  { value: 'peopleAnimals', label: 'People & Animals' },
  { value: 'places', label: 'Places' },
  { value: 'pronouns', label: 'Pronouns' },
  { value: 'things', label: 'Things' },
  { value: 'timeRelated', label: 'Time Related' },
  { value: 'verbs', label: 'Verbs' },
];

// "words" and "fastPhrases" come from the vocabulary sheet; "1"-"8" are
// generated sentences on the Reading Test's 1-8 scale.
export type TestDifficulty = 'fastPhrases' | 'words' | `${number}`;

// The vocabulary sheet category a Difficulty draws from, or null for
// generated sentences.
export function vocabCategoryFor(difficulty: TestDifficulty, wordCategory: WordCategory): WordCategory | null {
  if (difficulty === 'words') return wordCategory;
  if (difficulty === 'fastPhrases') return 'fastPhrases';
  return null;
}

// A word/phrase/sentence in every language it's known in so far. `source`
// is the language other translations are made from.
export type TestItem = {
  id: number;
  texts: Partial<Record<Language, string>>;
  source: Language;
};

// Session memory so the same words/sentences don't keep coming up
export type TestHistory = {
  usedWordsByCategory: Partial<Record<WordCategory, string[]>>;
  recentSentences: string[];
};

export async function translateText(text: string, from: Language, to: Language): Promise<string> {
  if (!text.trim() || from === to) return text;

  const response = await fetch('/api/translate', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text, from, to }),
  });
  // A 429 for the AI limit opens the rate limit dialog
  void reportRateLimit(response);

  const data = await response.json();

  if (!response.ok) {
    throw new Error(data.error || 'Failed to translate text');
  }

  return data.translation;
}

// Fills in the item's text for each of the given languages it doesn't have yet
export async function withLanguages(item: TestItem, languages: Language[]): Promise<TestItem> {
  const sourceText = item.texts[item.source] ?? '';
  const missing = Array.from(new Set(languages)).filter((lang) => item.texts[lang] === undefined);
  const translated = await Promise.all(
    missing.map(async (lang) => [lang, await translateText(sourceText, item.source, lang)] as const)
  );
  return { ...item, texts: { ...item.texts, ...Object.fromEntries(translated) } };
}

// Gets a new item from the vocabulary sheet or, for 1-8, a generated
// sentence, and records it in `history`.
export async function fetchTestItem(
  id: number,
  difficulty: TestDifficulty,
  wordCategory: WordCategory,
  learnLanguage: Language,
  userLanguage: Language,
  history: TestHistory
): Promise<TestItem> {
  const vocabCategory = vocabCategoryFor(difficulty, wordCategory);

  if (vocabCategory) {
    const response = await fetch('/api/language/word', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        category: vocabCategory,
        usedWords: history.usedWordsByCategory[vocabCategory] ?? [],
      }),
    });
    const data = await response.json();
    if (!response.ok) {
      throw new Error(data.error || 'Failed to get a new word');
    }

    history.usedWordsByCategory[vocabCategory] = [
      ...(history.usedWordsByCategory[vocabCategory] ?? []),
      data.vietnamese,
    ].slice(-100);
    // The vocabulary is Vietnamese/English; other languages are translated
    // from the English.
    return { id, texts: { Vietnamese: data.vietnamese, English: data.english }, source: 'English' };
  }

  const response = await fetch('/api/language/writing-test', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      learnLanguage,
      userLanguage,
      difficulty: Number(difficulty),
      avoid: history.recentSentences,
    }),
  });
  // A 429 for the AI limit opens the rate limit dialog
  void reportRateLimit(response);
  const data = await response.json();
  if (!response.ok) {
    throw new Error(data.error || 'Failed to generate a sentence');
  }

  history.recentSentences = [...history.recentSentences, data.sentence].slice(-20);
  return {
    id,
    texts: { [userLanguage]: data.translation, [learnLanguage]: data.sentence },
    source: learnLanguage,
  };
}

// Pairs up the words of a text and its translation for coloring, or null if
// that fails (the text is then shown uncolored).
export async function alignTexts(
  sentence: string,
  from: Language,
  translation: string,
  to: Language
): Promise<{ sentenceSegments: AlignedSegment[]; translationSegments: AlignedSegment[] } | null> {
  if (!sentence.trim() || !translation.trim() || from === to) return null;

  try {
    const response = await fetch('/api/language/align', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ sentence, from, translation, to }),
    });
    // A 429 for the AI limit opens the rate limit dialog
    void reportRateLimit(response);
    if (!response.ok) return null;
    const data = await response.json();
    return { sentenceSegments: data.sentenceSegments, translationSegments: data.translationSegments };
  } catch {
    return null;
  }
}

function playTones(
  tones: { frequency: number; start: number; duration: number }[],
  type: OscillatorType
) {
  const AudioCtx =
    window.AudioContext ??
    (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
  if (!AudioCtx) return;

  const ctx = new AudioCtx();
  let end = 0;
  for (const { frequency, start, duration } of tones) {
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = type;
    osc.frequency.value = frequency;
    const t0 = ctx.currentTime + start;
    gain.gain.setValueAtTime(0.0001, t0);
    gain.gain.exponentialRampToValueAtTime(0.25, t0 + 0.02);
    gain.gain.exponentialRampToValueAtTime(0.0001, t0 + duration);
    osc.connect(gain).connect(ctx.destination);
    osc.start(t0);
    osc.stop(t0 + duration);
    end = Math.max(end, start + duration);
  }
  setTimeout(() => ctx.close(), (end + 0.1) * 1000);
}

export const playChime = () =>
  playTones(
    [
      { frequency: 880, start: 0, duration: 0.35 },
      { frequency: 1318.5, start: 0.12, duration: 0.5 },
    ],
    'sine'
  );

export const playError = () =>
  playTones(
    [
      { frequency: 196, start: 0, duration: 0.18 },
      { frequency: 156, start: 0.16, duration: 0.3 },
    ],
    'square'
  );

// The speaker /api/speak is asked for; the server picks the voice for the language (src/lib/voiceSettings.ts)
// The slow ones are the language's slow, deliberate voices: what the site speaks with, except when a learner presses a
// normal-speed (green) button (src/components/SpeakButtons.tsx).
export const MALE_VOICE = 'male';
export const FEMALE_VOICE = 'female';
export const MALE_SLOW_VOICE = 'male-slow';
export const FEMALE_SLOW_VOICE = 'female-slow';
export type SpeakerGender = typeof MALE_VOICE | typeof FEMALE_VOICE;
export type Speaker = SpeakerGender | typeof MALE_SLOW_VOICE | typeof FEMALE_SLOW_VOICE;

export const speakerGender = (voice: Speaker): SpeakerGender =>
  voice === FEMALE_VOICE || voice === FEMALE_SLOW_VOICE ? FEMALE_VOICE : MALE_VOICE;
export const slowSpeaker = (gender: SpeakerGender): Speaker => (gender === FEMALE_VOICE ? FEMALE_SLOW_VOICE : MALE_SLOW_VOICE);

// How fast the page plays a slow voice's audio when the server had only a normal-speed voice (the pitch is kept)
const SLOWED_PLAYBACK_RATE = 0.75;

// Audio already played on this page, so pressing a speaker button again plays at once (no new request or paid
// call). Kept in memory only, as object URLs, for the last SPEECH_CACHE_SIZE clips; a request being made is shared.
const SPEECH_CACHE_SIZE = 40;
const SPEECH_TIMEOUT_MS = 30_000;
type SpeechClip = { url: string; rate: number };
const speechCache = new Map<string, Promise<SpeechClip>>();
// The clip playing now: a new one stops it, so voices never talk over each other
let playingAudio: HTMLAudioElement | null = null;

function speechClip(text: string, voice: Speaker, language: string): Promise<SpeechClip> {
  const key = [language, voice, text].join('\u0000');
  const cached = speechCache.get(key);
  if (cached) {
    speechCache.delete(key);
    speechCache.set(key, cached);
    return cached;
  }
  const gender = speakerGender(voice);
  const slow = voice === slowSpeaker(gender);
  const request = (async () => {
    let response: Response;
    try {
      response = await fetch('/api/speak', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ text, gender, slow, language }),
        signal: typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(SPEECH_TIMEOUT_MS) : undefined,
      });
    } catch (error) {
      const timedOut = error instanceof Error && error.name === 'TimeoutError';
      throw new Error(
        timedOut ? 'The voice took too long to load. Please try again.' : 'Couldn\'t reach the voice. Check your connection and try again.'
      );
    }
    // A 429 for the AI limit opens the rate limit dialog
    void reportRateLimit(response);
    if (!response.ok) {
      const data = await response.json().catch(() => ({}));
      throw new Error(data.error || 'Failed to generate speech');
    }
    const rate = slow && response.headers.get('X-Voice-Slow') !== 'true' ? SLOWED_PLAYBACK_RATE : 1;
    return { url: URL.createObjectURL(await response.blob()), rate };
  })();
  speechCache.set(key, request);
  // Failures aren't kept: the next press tries again
  request.catch(() => {
    if (speechCache.get(key) === request) speechCache.delete(key);
  });
  while (speechCache.size > SPEECH_CACHE_SIZE) {
    const [oldest, clip] = speechCache.entries().next().value!;
    speechCache.delete(oldest);
    clip.then(({ url }) => URL.revokeObjectURL(url), () => undefined);
  }
  return request;
}

// Speaks text (in `language`, the language of the text) through /api/speak. Resolves once playback starts, or with
// untilEnd once it has finished (or was stopped by another clip), so callers can chain clips.
export async function speakText(
  text: string,
  voice: Speaker,
  language: string,
  options: { untilEnd?: boolean } = {}
): Promise<void> {
  const { url, rate } = await speechClip(text, voice, language);
  playingAudio?.pause();
  const audio = new Audio(url);
  audio.playbackRate = rate;
  playingAudio = audio;
  const ended = new Promise<void>((resolve, reject) => {
    audio.onended = () => resolve();
    // Stopped by a newer clip
    audio.onpause = () => {
      if (!audio.ended) resolve();
    };
    audio.onerror = () => reject(new Error('Failed to play audio. Please try again.'));
  });
  ended.catch(() => undefined);
  try {
    await audio.play();
  } catch (error) {
    // Some browsers (Safari) only let sound start right after a tap; the clip is ready now, so a second tap plays it
    if (error instanceof Error && error.name === 'NotAllowedError') {
      throw new Error('Your browser blocked the sound. Press the speaker button again to play it.');
    }
    throw new Error('Failed to play audio. Please try again.');
  }
  if (options.untilEnd) await ended;
}

// Questions per test; the passing score is shared with the server
export const TEST_LENGTH = 10;
export { PASSING_SCORE } from '@/lib/languageLevels';

// The 1-8 sentence Difficulty scale (one per belt level) shared by the test tabs
export const DIFFICULTY_LEVELS = Array.from({ length: MAX_BELT_LEVEL }, (_, i) => i + 1);

const DIFFICULTY_LABELS: Record<number, string> = {
  1: 'Beginner',
  3: 'Easy',
  5: 'Intermediate',
  8: 'Difficult',
};

export const difficultyOptionLabel = (level: number) =>
  DIFFICULTY_LABELS[level] ? `${level} - ${DIFFICULTY_LABELS[level]}` : String(level);

// The signed-in user's belt progress, by language
export type ProgressMap = Partial<Record<Language, LanguageProgress>>;

// Loads the user's progress, whether they're an Admin and their saved
// "want to learn" / "I speak" languages; null when signed out (progress
// isn't tracked)
export async function fetchLanguageProgress(): Promise<{
  progressByLanguage: ProgressMap;
  isAdmin: boolean;
  activeLearningLanguage: Language | null;
  nativeLanguage: Language | null;
} | null> {
  const response = await fetch('/api/language/progress');
  if (response.status === 401) return null;
  const data = await response.json();
  if (!response.ok) {
    throw new Error(data.error || 'Failed to load your progress');
  }
  return {
    progressByLanguage: Object.fromEntries(
      (data.progress as LanguageProgress[]).map((entry) => [entry.language, entry])
    ),
    isAdmin: isAdmin(data.role),
    activeLearningLanguage: isLanguage(data.activeLearningLanguage) ? data.activeLearningLanguage : null,
    nativeLanguage: isLanguage(data.nativeLanguage) ? data.nativeLanguage : null,
  };
}

// Splits a typed answer into runs of letters that match the expected text
// and letters that don't, for showing the mistakes in red. Uses the longest
// common subsequence, so one missing or extra letter only marks that spot
// rather than everything after it.
export function markMismatchedLetters(input: string, expected: string): { text: string; wrong: boolean }[] {
  const a = Array.from(input);
  const b = Array.from(expected);
  // lcs[i][j] = length of the longest common subsequence of a[i..] and b[j..]
  const lcs = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i][j] = a[i] === b[j] ? lcs[i + 1][j + 1] + 1 : Math.max(lcs[i + 1][j], lcs[i][j + 1]);
    }
  }

  const runs: { text: string; wrong: boolean }[] = [];
  const push = (char: string, wrong: boolean) => {
    const last = runs[runs.length - 1];
    if (last && last.wrong === wrong) last.text += char;
    else runs.push({ text: char, wrong });
  };
  let i = 0;
  let j = 0;
  while (i < a.length) {
    if (j < b.length && a[i] === b[j]) {
      push(a[i], false);
      i++;
      j++;
    } else if (j < b.length && lcs[i][j + 1] >= lcs[i + 1][j]) {
      // A letter of the expected text is missing here; nothing typed to mark
      j++;
    } else {
      push(a[i], true);
      i++;
    }
  }
  return runs;
}

// The belt level a Difficulty corresponds to; null for Fast Phrases/Words
export function difficultyLevel(difficulty: TestDifficulty | number): number | null {
  const level = Number(difficulty);
  return Number.isInteger(level) && level >= 1 ? level : null;
}

// Saves a completed Training or a test score. Resolves to 'signedOut' when
// there's no account to save it to.
export async function recordLanguageResult(input: {
  language: Language;
  level: number | null;
  activity: LanguageActivity;
  score?: number;
}): Promise<RecordedActivity | 'signedOut'> {
  const response = await fetch('/api/language/progress', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...input, score: input.score ?? null }),
  });
  if (response.status === 401) return 'signedOut';
  const data = await response.json();
  if (!response.ok) {
    throw new Error(data.error || 'Failed to save your progress');
  }
  return data as RecordedActivity;
}

// Adds a language to the signed-in user's profile at Level 0 (no-op if
// already started). Resolves to null when signed out.
export async function startLanguageProgress(language: Language): Promise<LanguageProgress | null> {
  const response = await fetch('/api/language/progress/start', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ language }),
  });
  if (response.status === 401) return null;
  const data = await response.json();
  if (!response.ok) {
    throw new Error(data.error || 'Failed to add language');
  }
  return data.progress as LanguageProgress;
}

// Saves the signed-in user's "want to learn" and/or "I speak" picks so the
// Language page can restore them next time. Ignored when signed out.
export async function saveLanguagePreferences(preferences: {
  activeLearningLanguage?: Language;
  nativeLanguage?: Language;
}): Promise<void> {
  const response = await fetch('/api/account/languages', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(preferences),
  });
  if (!response.ok && response.status !== 401) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || 'Failed to save your languages');
  }
}
