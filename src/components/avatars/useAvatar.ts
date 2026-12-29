'use client';

import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';
import { AvatarSession, type EndReason } from '@/lib/avatars/avatarSession';
import type { AvatarLink } from '@/lib/avatars/view';
import type { FriendScenario } from '@/lib/friendScenarios';
import type { Language } from '@/lib/languages';

export type AvatarControls = {
  link: AvatarLink;
  // Why it was refused or ended by itself
  reason: string | null;
  video: RefObject<HTMLVideoElement | null>;
  audio: RefObject<HTMLAudioElement | null>;
  // The session, for the conversation to speak through; null before the first
  session: () => AvatarSession | null;
  // Billing starts here: only from the learner's own press. Resolves when it's live, or isn't going to be
  start: (chat: { scenario: FriendScenario; language: Language }) => Promise<void>;
  stop: (reason: EndReason) => void;
  // Told whenever the connection changes, at once (not on the next render)
  listen: (listener: (() => void) | null) => void;
};

// A live character's session for the Friend tab's life (docs/ai-avatars.md): nothing starts by itself, and it ends when
// the page or the tab goes
export function useAvatar(): AvatarControls {
  const video = useRef<HTMLVideoElement>(null);
  const audio = useRef<HTMLAudioElement>(null);
  const current = useRef<AvatarSession | null>(null);
  const onLink = useRef<(() => void) | null>(null);
  const settled = useRef<(() => void)[]>([]);
  const [view, setView] = useState<{ link: AvatarLink; reason: string | null }>({ link: 'off', reason: null });

  const stop = useCallback((reason: EndReason) => current.current?.stop(reason), []);
  useEffect(() => {
    const close = () => stop('pageClosed');
    window.addEventListener('pagehide', close);
    return () => {
      window.removeEventListener('pagehide', close);
      close();
    };
  }, [stop]);

  const start = useCallback(async (chat: { scenario: FriendScenario; language: Language }) => {
    if (!video.current || !audio.current) return;
    // The panel's elements are new each time the tab opens
    if (current.current && !current.current.uses(video.current)) {
      current.current.stop('pageClosed');
      current.current = null;
    }
    if (!current.current) {
      const session: AvatarSession = new AvatarSession({ video: video.current, audio: audio.current }, () => {
        if (current.current !== session) return;
        setView({ link: session.link, reason: session.refusal });
        onLink.current?.();
        if (session.link !== 'connecting') settled.current.splice(0).forEach((done) => done());
      });
      current.current = session;
    }
    const session = current.current;
    void session.start(chat);
    if (session.link === 'connecting') await new Promise<void>((done) => settled.current.push(done));
  }, []);
  const session = useCallback(() => current.current, []);
  const listen = useCallback((listener: (() => void) | null) => {
    onLink.current = listener;
  }, []);
  return { ...view, video, audio, session, start, stop, listen };
}
