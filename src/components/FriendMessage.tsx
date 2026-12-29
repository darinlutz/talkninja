'use client';

import { useEffect, useRef, useState } from 'react';
import ColoredSegments from '@/components/ColoredSegments';
import type { GrammarToken } from '@/lib/grammarCheck';
import { alignTexts, translateText } from '@/lib/languageTestClient';
import type { Language } from '@/lib/languages';
import type { AlignedSegment } from '@/lib/wordAlignment';

export type FriendChatMessage = { id: number; role: 'user' | 'assistant'; content: string };

type Alignment = { sentenceSegments: AlignedSegment[]; translationSegments: AlignedSegment[] } | null;

// Translations and colors already made on this page, so hiding and showing them, or coming back to the tab, makes no
// new AI calls. In memory only; failures aren't kept.
const translations = new Map<string, Promise<string>>();
const alignments = new Map<string, Promise<Alignment>>();
const CACHE_SIZE = 200;

function remember<T>(cache: Map<string, Promise<T>>, key: string, make: () => Promise<T>): Promise<T> {
  const known = cache.get(key);
  if (known) return known;
  const made = make();
  cache.set(key, made);
  made.then(
    (value) => {
      if (value === null) cache.delete(key);
    },
    () => {
      cache.delete(key);
    }
  );
  if (cache.size > CACHE_SIZE) cache.delete(cache.keys().next().value!);
  return made;
}

// An interrupted reply is shortened just after it arrives, so a moment is left before translating it
const SETTLE_MS = 400;

// One message of the Friend tab's chat, typed or spoken, with its translation under it and each word in the same color
// as its translation (like the Reading & Speaking tab). A typed message with mistakes also shows its corrections.
export default function FriendMessage({
  message,
  corrections,
  learnLanguage,
  userLanguage,
  showTranslation,
  onGrow,
}: {
  message: FriendChatMessage;
  corrections?: GrammarToken[];
  learnLanguage: Language;
  userLanguage: Language;
  showTranslation: boolean;
  // The translation appeared, so the message is taller
  onGrow: () => void;
}) {
  const { role, content } = message;
  const [translated, setTranslated] = useState<{ content: string; text: string | null; alignment: Alignment } | null>(null);
  const grown = useRef(onGrow);
  useEffect(() => {
    grown.current = onGrow;
  });

  const wanted = showTranslation && learnLanguage !== userLanguage && content.trim() !== '';
  useEffect(() => {
    if (!wanted) return;
    let isCurrent = true;
    const timer = setTimeout(async () => {
      const key = [learnLanguage, userLanguage, content].join('\u0000');
      try {
        const text = await remember(translations, key, () => translateText(content, learnLanguage, userLanguage));
        if (!isCurrent) return;
        setTranslated({ content, text, alignment: null });
        const alignment = await remember(alignments, key, () => alignTexts(content, learnLanguage, text, userLanguage));
        // Coloring is a nice-to-have; without it the text stays plain
        if (isCurrent && alignment) setTranslated({ content, text, alignment });
      } catch {
        if (isCurrent) setTranslated({ content, text: null, alignment: null });
      }
    }, SETTLE_MS);
    return () => {
      isCurrent = false;
      clearTimeout(timer);
    };
  }, [wanted, content, learnLanguage, userLanguage]);

  const current = wanted && translated?.content === content ? translated : null;
  const shown = current !== null;
  useEffect(() => {
    if (shown) grown.current();
  }, [shown]);

  const hasMistakes = corrections?.some((token) => !token.isCorrect) ?? false;

  return (
    <div className={`flex ${role === 'user' ? 'justify-end' : 'justify-start'}`}>
      <div className={`chat-bubble ${role === 'user' ? 'chat-bubble-me' : 'chat-bubble-friend'}`}>
        <div>{current?.alignment ? <ColoredSegments segments={current.alignment.sentenceSegments} tone="dark" /> : content}</div>
        {corrections && !hasMistakes && <div className="chat-note text-green-300">✓ No mistakes</div>}
        {corrections && hasMistakes && (
          <div className="chat-note">
            {corrections.map((token, i) => (
              <span key={i}>
                {token.isCorrect ? (
                  <span className="text-green-300">{token.word}</span>
                ) : (
                  <>
                    <span className="text-red-300">{token.word}</span>{' '}
                    <span className="bg-white text-blue-700 px-1 rounded">{token.correct}</span>
                  </>
                )}
                {i < corrections.length - 1 ? ' ' : ''}
              </span>
            ))}
          </div>
        )}
        {wanted && (
          <div className="chat-translation">
            {!current
              ? '…'
              : current.text === null
                ? "The translation couldn't load."
                : current.alignment
                  ? <ColoredSegments segments={current.alignment.translationSegments} tone="dark" />
                  : current.text}
          </div>
        )}
      </div>
    </div>
  );
}
