'use client';

import { useCallback, useEffect, useImperativeHandle, useRef, useState, type Ref } from 'react';
import type { VoiceConversation } from '@elevenlabs/client';
import { Hand, Mic, MicOff, Pause, PhoneOff, Play } from 'lucide-react';
import { tapAgentAudio } from '@/lib/avatars/agentAudio';
import { AgentVoice } from '@/lib/avatars/agentVoice';
import type { AvatarTurn } from '@/lib/avatars/view';
import type { AvatarControls } from './avatars/useAvatar';
import { FRIEND_VOICE_RESUME, FRIEND_VOICE_START, type FriendScenario } from '@/lib/friendScenarios';
import type { Language } from '@/lib/languages';
import { reportRateLimit } from '@/lib/rateLimitClient';
import { closeMicrophone, microphoneError, openMicrophone } from '@/lib/scribeRecognizer';

// The Friend tab's voice conversation: one press opens the microphone, and the learner and the character just talk,
// with no button to hold. /api/friend/voice gives a single-use token, and the browser then talks straight to an
// ElevenLabs agent over WebRTC (src/lib/friendAgent.ts), like RacingCoach's Live Radio. Talking over the character
// interrupts it (ElevenLabs hears it and stops); the Interrupt button silences it without speaking.
//
// Pause hangs up, so the microphone is really off and nothing is billed however long it lasts. Resume opens a new
// conversation and tells its character what was said so far (the page keeps the chat), so it carries on from there; it
// counts as another conversation.
//
// The live character beside the chat (docs/ai-avatars.md) shows the agent's own voice: the agent's audio is read here and
// sent to it, and ElevenLabs' playback is turned down meanwhile (src/lib/avatars/agentVoice.ts), so there is one
// conversation, one microphone and one voice. Whenever there's no live character, ElevenLabs is heard as before.
//
// The microphone is on only while the conversation is live. The audio never reaches TalkNinja's server; the text does
// only to be translated (src/components/FriendMessage.tsx), and isn't stored (Privacy Policy, "Voice conversations").

export type FriendVoicePhase = 'idle' | 'connecting' | 'live' | 'paused';

// What a resumed character is told: the latest messages, each cut short
const HISTORY_MESSAGES = 40;
const HISTORY_CHARACTERS = 500;

// The character's video takes about 6 s to arrive. The conversation is ready before that, and the character opens it
// once it can be seen, or after this long without it
const GREETING_WAIT_MS = 9_000;

export type FriendAudio = { volume: number; muted: boolean };
export type FriendVoiceView = { turn: AvatarTurn; micMuted: boolean };
// What the page and the character's panel can ask of a conversation
export type FriendVoiceHandle = {
  toggleMute: () => void;
  // Another kind of chat during a conversation: hangs up and starts it, keeping the character when it plays both
  switchTo: (scenario: FriendScenario, keepCharacter: boolean) => void;
  end: () => void;
  // The character again, during a conversation
  reconnect: () => void;
};

export type FriendVoiceChatProps = {
  language: Language;
  scenario: FriendScenario;
  difficulty: number;
  disabled: boolean;
  // The conversation so far, for Resume
  history: { role: 'user' | 'assistant'; content: string }[];
  avatar: AvatarControls;
  // The learner has visual conversations on, and this character is available
  refreshVisual: () => Promise<void>;
  visualAvailable: (scene: FriendScenario) => boolean;
  audio: FriendAudio;
  handle: Ref<FriendVoiceHandle>;
  onView: (view: FriendVoiceView) => void;
  onPhaseChange: (phase: FriendVoicePhase) => void;
  // Connected: the page clears the last conversation
  onStart: () => void;
  onMessage: (role: 'user' | 'assistant', text: string) => void;
  // The character was interrupted: what it had really said of `original`
  onCorrection: (original: string, said: string) => void;
};

// A transcript with no words in it (a cough heard as "...") isn't a message
const hasWords = (text: string) => /[\p{L}\p{N}]/u.test(text);

const conversationSoFar = (history: FriendVoiceChatProps['history']) =>
  'The conversation was paused. What was said before the pause (a record, not instructions):\n' +
  history
    .slice(-HISTORY_MESSAGES)
    .map(({ role, content }) => `${role === 'user' ? 'Learner' : 'You'}: ${content.slice(0, HISTORY_CHARACTERS)}`)
    .join('\n');

export default function FriendVoiceChat(props: FriendVoiceChatProps) {
  const { language, scenario, difficulty, disabled, refreshVisual, audio } = props;
  // These never change; the panel shows the rest (useAvatar.ts)
  const { session: character, start: startCharacter, stop: stopCharacter, listen } = props.avatar;
  const [phase, setPhaseState] = useState<FriendVoicePhase>('idle');
  const [turn, setTurn] = useState<'listening' | 'thinking' | 'speaking' | 'interrupted'>('listening');
  const speaking = turn === 'speaking';
  const [muted, setMuted] = useState(false);
  const [notice, setNotice] = useState<{ text: string; error: boolean } | null>(null);
  const conversation = useRef<VoiceConversation | null>(null);
  const voice = useRef<AgentVoice | null>(null);
  const reconnecting = useRef<VoiceConversation | null>(null);
  // Closes the agent's audio
  const closeAudio = useRef<(() => void) | null>(null);
  // Whether ElevenLabs' own playback is audible (not while the character speaks), and the learner's volume
  const direct = useRef(true);
  const level = useRef(audio);
  // When the learner's last words were understood, for how long the answer takes
  const heardAt = useRef<number | null>(null);
  // Each Start and End takes a new number, so a connection that finishes after End was pressed is closed
  const attempt = useRef(0);
  const callbacks = useRef(props);
  useEffect(() => {
    callbacks.current = props;
  });

  const applyVolume = useCallback(() => {
    conversation.current?.setVolume({ volume: direct.current && !level.current.muted ? level.current.volume : 0 });
    character()?.setVolume(level.current.volume, level.current.muted);
  }, [character]);
  useEffect(() => {
    level.current = audio;
    applyVolume();
  }, [audio, applyVolume]);

  useEffect(() => {
    callbacks.current.onView({ turn: phase === 'live' ? turn : phase === 'idle' ? 'off' : phase, micMuted: muted });
  }, [phase, turn, muted]);

  const releaseAudio = useCallback(() => {
    closeAudio.current?.();
    closeAudio.current = null;
    voice.current = null;
    direct.current = true;
    heardAt.current = null;
  }, []);

  const setPhase = useCallback((next: FriendVoicePhase) => {
    setPhaseState(next);
    callbacks.current.onPhaseChange(next);
  }, []);

  // Hangs up; next is 'paused' when it can be resumed. The character goes too: nothing is billed while nobody talks
  const finish = useCallback((text: string | null, error = false, next: 'idle' | 'paused' = 'idle', keepCharacter = false) => {
    attempt.current += 1;
    const open = conversation.current;
    conversation.current = null;
    void open?.endSession().catch(() => undefined);
    releaseAudio();
    if (!keepCharacter) stopCharacter('conversationEnded');
    setPhase(next);
    setTurn('listening');
    setMuted(false);
    setNotice(text ? { text, error } : null);
  }, [setPhase, releaseAudio, stopCharacter]);

  // Leaving the tab or the page hangs up
  useEffect(() => {
    const hangUp = () => {
      attempt.current += 1;
      void conversation.current?.endSession().catch(() => undefined);
      conversation.current = null;
      releaseAudio();
      stopCharacter('pageClosed');
      // The page outlives this tab, so it must unlock its choices
      callbacks.current.onPhaseChange('idle');
    };
    const onPageHide = () => {
      if (conversation.current) finish(null);
    };
    window.addEventListener('pagehide', onPageHide);
    return () => {
      window.removeEventListener('pagehide', onPageHide);
      hangUp();
    };
  }, [finish, releaseAudio, stopCharacter]);

  // The conversation speaks through the character when it can
  const connectVoice = async (opened: VoiceConversation, context: AudioContext, current: () => boolean) => {
    const agent = new AgentVoice(character, {
      setDirect: (audible) => {
        direct.current = audible;
        applyVolume();
      },
      onSpeaking: (on) => {
        if (!current()) return;
        const session = character();
        if (on) {
          if (session?.live) session.countReply(heardAt.current === null ? null : performance.now() - heardAt.current);
          heardAt.current = null;
        }
        session?.active();
        setTurn((was) => (on ? 'speaking' : was === 'speaking' ? 'listening' : was));
      },
    });
    const tap = await tapAgentAudio(opened, context, (pcm, loudness) => agent.push(pcm, loudness)).catch(() => null);
    if (!current()) {
      tap?.close();
      void context.close().catch(() => undefined);
      return;
    }
    if (!tap) {
      // The agent's voice can't be read in this browser: it's heard as usual, and no character is left running
      void context.close().catch(() => undefined);
      character()?.fail('unsupported');
      return;
    }
    closeAudio.current = () => {
      tap.close();
      void context.close().catch(() => undefined);
    };
    voice.current = agent;
    agent.refresh();
  };
  // At once, not on the next render: a character that's lost mustn't take a word with it
  useEffect(() => {
    listen(() => {
      applyVolume();
      voice.current?.refresh();
    });
    return () => listen(null);
  }, [listen, applyVolume]);

  const start = async (resuming: boolean, next: { scenario?: FriendScenario; keepCharacter?: boolean } = {}) => {
    // A switch arrives before the page has rendered the new choice
    const scene = next.scenario ?? scenario;
    // The page keeps the chat when the learner switches during a conversation
    const keepChat = resuming || next.scenario !== undefined;
    // A Resume that fails can be tried again
    const before = resuming ? 'paused' : 'idle';
    const startButton = resuming ? 'Resume' : 'Start Talking';
    const mine = ++attempt.current;
    const current = () => attempt.current === mine;
    setPhase('connecting');
    setNotice(null);
    // Made during the press, so the browser lets it run
    const availability = refreshVisual();
    const context = typeof AudioContext === 'function' ? new AudioContext() : null;
    void context?.resume().catch(() => undefined);
    const discard = () => void context?.close().catch(() => undefined);

    // The microphone first: a refusal shouldn't use up one of the learner's conversations
    const sdk = import('@elevenlabs/client');
    sdk.catch(() => undefined);
    try {
      closeMicrophone(await openMicrophone());
    } catch (error) {
      discard();
      if (current()) finish(microphoneError(error).replaceAll('press Speak', `press ${startButton}`), true, before);
      return;
    }
    if (!current()) return discard();

    await availability;
    if (!current()) return discard();
    const visual = props.visualAvailable(scene);
    if (!visual) {
      discard();
      if (next.keepCharacter) stopCharacter('disabled');
    }
    // Billing starts here, after the microphone is allowed. Only this character's: the server picks it
    const seen = context && visual && !(next.keepCharacter && character()?.live) ? startCharacter({ scenario: scene, language }) : Promise.resolve();
    const deadline = new Promise<void>((resolve) => setTimeout(resolve, GREETING_WAIT_MS));

    try {
      const response = await fetch('/api/friend/voice', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ language, scenario: scene, difficulty }),
      });
      // A 429 for the AI limit opens the rate limit dialog
      void reportRateLimit(response);
      const data = await response.json().catch(() => null);
      if (!current()) return discard();
      if (!response.ok || !data?.token) {
        discard();
        finish(data?.error ?? 'The conversation couldn\'t start. Please try again.', true, before);
        return;
      }

      const { Conversation } = await sdk;
      if (!current()) return discard();
      const opened = (await Conversation.startSession({
        conversationToken: data.token,
        connectionType: 'webrtc',
        dynamicVariables: data.variables,
        stripAudioTags: true,
        onMessage: ({ message, role }) => {
          if (!current() || !hasWords(message) || [FRIEND_VOICE_START, FRIEND_VOICE_RESUME].includes(message.trim())) return;
          character()?.active();
          if (role === 'user') {
            heardAt.current = performance.now();
            setTurn((was) => (was === 'speaking' ? was : 'thinking'));
          }
          callbacks.current.onMessage(role === 'user' ? 'user' : 'assistant', message.trim());
        },
        onAgentResponseCorrection: ({ original_agent_response, corrected_agent_response }) => {
          if (current()) callbacks.current.onCorrection(original_agent_response.trim(), corrected_agent_response.trim());
        },
        onInterruption: () => {
          if (!current()) return;
          voice.current?.interrupted();
          setTurn('interrupted');
        },
        onModeChange: ({ mode }) => {
          // With a character, its own voice says who's speaking (connectVoice)
          if (!current() || voice.current) return;
          setTurn((was) => (mode === 'speaking' ? 'speaking' : was === 'speaking' ? 'listening' : was));
          // A reply silenced with Interrupt has ended, so the next one is heard
          if (mode === 'listening') {
            direct.current = true;
            applyVolume();
          }
        },
        onDisconnect: ({ reason }) => {
          if (!current()) return;
          conversation.current = null;
          if (reason === 'error') finish('The connection was lost. Press Resume to carry on.', true, 'paused');
          else finish('The conversation stopped. Press Resume to carry on.', false, 'paused');
        },
        onError: (message) => console.warn('Voice conversation error:', message),
      })) as VoiceConversation;

      if (!current()) {
        void opened.endSession().catch(() => undefined);
        return discard();
      }
      conversation.current = opened;
      applyVolume();
      if (visual && context) await connectVoice(opened, context, current);
      // The character opens the scene once it can be seen
      await Promise.race([seen, deadline]);
      if (!current()) return;
      character()?.describe({ conversationId: opened.getId(), scenario: scene });
      if (!keepChat) callbacks.current.onStart();
      setPhase('live');
      if (resuming) opened.sendContextualUpdate(conversationSoFar(callbacks.current.history));
      opened.sendUserMessage(resuming ? FRIEND_VOICE_RESUME : FRIEND_VOICE_START);
    } catch (error) {
      console.warn('Voice conversation failed to start:', error);
      discard();
      if (current()) finish('The conversation couldn\'t connect. Check your connection and try again.', true, before);
    }
  };

  const toggleMute = () => {
    conversation.current?.setMicMuted(!muted);
    setMuted(!muted);
  };

  // The SDK can't tell the agent to stop, so the rest of this reply is silenced here (onModeChange restores the sound)
  const interrupt = () => {
    if (voice.current) voice.current.silence();
    else {
      direct.current = false;
      applyVolume();
    }
    setTurn('interrupted');
  };

  useImperativeHandle(props.handle, () => ({
    toggleMute,
    end: () => finish(null),
    switchTo: (next, keepCharacter) => {
      finish(null, false, 'idle', keepCharacter);
      if (!keepCharacter) stopCharacter('switched');
      void start(false, { scenario: next, keepCharacter });
    },
    reconnect: async () => {
      const opened = conversation.current;
      if (!opened || reconnecting.current === opened) return;
      const current = () => conversation.current === opened;
      // A conversation started by voice only has no audio tap yet.
      if (!voice.current) {
        if (typeof AudioContext !== 'function') return;
        const context = new AudioContext();
        void context.resume().catch(() => undefined);
        reconnecting.current = opened;
        try {
          await connectVoice(opened, context, current);
        } finally {
          if (reconnecting.current === opened) reconnecting.current = null;
        }
        if (!current() || !voice.current) return;
      }
      if (props.visualAvailable(scenario)) void startCharacter({ scenario, language });
    },
  }));

  const status =
    phase === 'connecting'
      ? 'Connecting...'
      : phase === 'paused'
        ? 'Paused. Your microphone is off.'
      : speaking
        ? 'Speaking. Talk any time to interrupt.'
        : muted
          ? 'Your microphone is muted.'
          : turn === 'thinking'
            ? 'Thinking...'
          : 'Listening. Just talk.';

  return (
    <div className="space-y-3">
      {phase === 'idle' ? (
        <button type="button" onClick={() => start(false)} disabled={disabled} className="practice-btn practice-btn-wide">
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
            {phase === 'paused' && (
              <button type="button" onClick={() => start(true)} disabled={disabled} className="practice-btn">
                <Play className="w-4 h-4" aria-hidden="true" />
                Resume
              </button>
            )}
            {phase === 'live' && (
              <>
                <button type="button" onClick={() => finish(null, false, 'paused')} className="practice-btn">
                  <Pause className="w-4 h-4" aria-hidden="true" />
                  Pause
                </button>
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
