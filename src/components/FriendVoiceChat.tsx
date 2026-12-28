'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { VoiceConversation } from '@elevenlabs/client';
import { Hand, Mic, MicOff, PhoneOff } from 'lucide-react';
import { FRIEND_VOICE_START, type FriendScenario } from '@/lib/friendScenarios';
import type { Language } from '@/lib/languages';
import { reportRateLimit } from '@/lib/rateLimitClient';
import { closeMicrophone, microphoneError, openMicrophone } from '@/lib/scribeRecognizer';

// The Friend tab's voice conversation: one press opens the microphone, and the learner and the character just talk,
// with no button to hold. /api/friend/voice gives a single-use token, and the browser then talks straight to an
// ElevenLabs agent over WebRTC (src/lib/friendAgent.ts), like RacingCoach's Live Radio. Talking over the character
// interrupts it (ElevenLabs hears it and stops); the Interrupt button silences it without speaking.
//
// The microphone is on only between Start and End. The audio and the text never reach TalkNinja's server; the text is
// shown in the page only (Privacy Policy, "Voice conversations").

type Phase = 'idle' | 'connecting' | 'live';

export type FriendVoiceChatProps = {
  language: Language;
  gender: string;
  scenario: FriendScenario;
  difficulty: number;
  disabled: boolean;
  // Connecting or talking: the page locks the choices the conversation was started with
  onActiveChange: (active: boolean) => void;
  // Connected: the page clears the last conversation
  onStart: () => void;
  onMessage: (role: 'user' | 'assistant', text: string) => void;
  // The character was interrupted: what it had really said of `original`
  onCorrection: (original: string, said: string) => void;
};

// A transcript with no words in it (a cough heard as "...") isn't a message
const hasWords = (text: string) => /[\p{L}\p{N}]/u.test(text);

export default function FriendVoiceChat(props: FriendVoiceChatProps) {
  const { language, gender, scenario, difficulty, disabled } = props;
  const [phase, setPhase] = useState<Phase>('idle');
  const [speaking, setSpeaking] = useState(false);
  const [muted, setMuted] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);
  const conversation = useRef<VoiceConversation | null>(null);
  // Each Start and End takes a new number, so a connection that finishes after End was pressed is closed
  const attempt = useRef(0);
  const callbacks = useRef(props);
  useEffect(() => {
    callbacks.current = props;
  });

  const finish = useCallback((text: string | null, error = false) => {
    attempt.current += 1;
    const open = conversation.current;
    conversation.current = null;
    void open?.endSession().catch(() => undefined);
    setPhase('idle');
    setSpeaking(false);
    setMuted(false);
    setNotice(text ? { text, error } : null);
    callbacks.current.onActiveChange(false);
  }, []);

  // Leaving the tab or the page hangs up
  useEffect(() => {
    const hangUp = () => {
      attempt.current += 1;
      void conversation.current?.endSession().catch(() => undefined);
      conversation.current = null;
      // The page outlives this tab, so it must unlock its choices
      callbacks.current.onActiveChange(false);
    };
    const onPageHide = () => {
      if (conversation.current) finish(null);
    };
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      hangUp();
    };
  }, [finish]);

  const start = async () => {
    const mine = ++attempt.current;
    const current = () => attempt.current === mine;
    setPhase('connecting');
    setNotice(null);
    callbacks.current.onActiveChange(true);

    // The microphone first: a refusal shouldn't use up one of the learner's conversations
    const sdk = import('@elevenlabs/client');
    sdk.catch(() => undefined);
    try {
      closeMicrophone(await openMicrophone());
    } catch (error) {
      if (current()) finish(microphoneError(error).replaceAll('press Speak', 'press Start Talking'), true);
      return;
    }
    if (!current()) return;

    try {
      const response = await fetch('/api/friend/voice', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ language, gender, scenario, difficulty }),
      });
      // A 429 for the AI limit opens the rate limit dialog
      void reportRateLimit(response);
      const data = await response.json().catch(() => null);
      if (!current()) return;
      if (!response.ok || !data?.token) {
        finish(data?.error ?? 'The conversation couldn\'t start. Please try again.', true);
        return;
      }

      const { Conversation } = await sdk;
      if (!current()) return;
      const opened = (await Conversation.startSession({
        conversationToken: data.token,
        connectionType: 'webrtc',
        dynamicVariables: data.variables,
        stripAudioTags: true,
        onMessage: ({ message, role }) => {
          if (!current() || !hasWords(message) || message.trim() === FRIEND_VOICE_START) return;
          callbacks.current.onMessage(role === 'user' ? 'user' : 'assistant', message.trim());
        },
        onAgentResponseCorrection: ({ original_agent_response, corrected_agent_response }) => {
          if (current()) callbacks.current.onCorrection(original_agent_response.trim(), corrected_agent_response.trim());
        },
        onModeChange: ({ mode }) => {
          if (!current()) return;
          setSpeaking(mode === 'speaking');
          // A reply silenced with Interrupt has ended, so the next one is heard
          if (mode === 'listening') conversation.current?.setVolume({ volume: 1 });
        },
        onDisconnect: ({ reason }) => {
          if (!current()) return;
          conversation.current = null;
          if (reason === 'error') finish('The connection was lost. Press Start Talking to talk again.', true);
          else finish('The conversation ended. Press Start Talking to talk again.');
        },
        onError: (message) => console.warn('Voice conversation error:', message),
      })) as VoiceConversation;

      if (!current()) {
        void opened.endSession().catch(() => undefined);
        return;
      }
      conversation.current = opened;
      callbacks.current.onStart();
      setPhase('live');
      opened.sendUserMessage(FRIEND_VOICE_START);
    } catch (error) {
      console.warn('Voice conversation failed to start:', error);
      if (current()) finish('The conversation couldn\'t connect. Check your connection and try again.', true);
    }
  };

  const toggleMute = () => {
    conversation.current?.setMicMuted(!muted);
    setMuted(!muted);
  };

  // The SDK can't tell the agent to stop, so the rest of this reply is silenced here (onModeChange restores the sound)
  const interrupt = () => {
    conversation.current?.setVolume({ volume: 0 });
    setSpeaking(false);
  };

  const status =
    phase === 'connecting'
      ? 'Connecting...'
      : speaking
        ? 'Speaking. Talk any time to interrupt.'
        : muted
          ? 'Your microphone is muted.'
          : 'Listening. Just talk.';

  return (
    <div className="space-y-3">
      {phase === 'idle' ? (
        <button type="button" onClick={start} disabled={disabled} className="practice-btn practice-btn-wide">
          <Mic className="w-5 h-5" aria-hidden="true" />
          Start Talking
        </button>
      ) : (
        <div className="friend-voice">
          <p className="friend-voice-status" role="status">
            <span
              aria-hidden="true"
              className={`friend-voice-dot ${phase === 'live' && !speaking && !muted ? 'friend-voice-dot-on' : ''}`}
            />
            {status}
          </p>
          <div className="flex flex-wrap gap-3">
            {phase === 'live' && (
              <>
                <button type="button" onClick={interrupt} disabled={!speaking} className="practice-btn-outline">
                  <Hand className="w-4 h-4" aria-hidden="true" />
                  Interrupt
                </button>
                <button type="button" onClick={toggleMute} aria-pressed={muted} className="practice-btn-ghost">
                  {muted ? <MicOff className="w-4 h-4" aria-hidden="true" /> : <Mic className="w-4 h-4" aria-hidden="true" />}
                  {muted ? 'Unmute' : 'Mute'}
                </button>
              </>
            )}
            <button type="button" onClick={() => finish(null)} className="practice-btn-danger">
              <PhoneOff className="w-4 h-4" aria-hidden="true" />
              {phase === 'connecting' ? 'Cancel' : 'End'}
            </button>
          </div>
        </div>
      )}
      {notice && <div className={notice.error ? 'practice-error' : 'practice-hint'}>{notice.text}</div>}
    </div>
  );
}
