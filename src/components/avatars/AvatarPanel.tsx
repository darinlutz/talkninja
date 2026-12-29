'use client';

import { ChevronDown, ChevronUp, Maximize2, Mic, MicOff, Minimize2, RefreshCw, Volume2, VolumeX } from 'lucide-react';
import Image from 'next/image';
import { useEffect, useRef, useState } from 'react';
import { AVATAR_CHARACTERS, type AvatarCharacter } from '@/lib/avatars/characters';
import { AVATAR_STATE_LABELS, avatarNotice, canReconnect, conversationState, linkState, type AvatarState } from '@/lib/avatars/view';
import type { FriendAudio, FriendVoiceView } from '../FriendVoiceChat';
import type { AvatarControls } from './useAvatar';

// The person the learner is talking to, beside the Friend tab's chat (docs/ai-avatars.md): the live video when there is
// one, else their portrait, with the connection and the conversation's state from what's really happening (view.ts).
// Nothing here starts a session but the learner's own press.

function StateDot({ state }: { state: AvatarState }) {
  return <span aria-hidden="true" className="avatar-dot" data-state={state} />;
}

export default function AvatarPanel({ character, role, language, avatar, view, enabled, available, onEnabled, onReconnect, onMic, audio, onAudio }: {
  character: AvatarCharacter;
  // Who they play in this kind of chat
  role: string;
  language: string;
  avatar: AvatarControls;
  view: FriendVoiceView;
  // The learner's own switch, and whether this character has live video for them. null until known
  enabled: boolean | null;
  available: boolean;
  onEnabled: (enabled: boolean) => void;
  onReconnect: () => void;
  onMic: () => void;
  audio: FriendAudio;
  onAudio: (audio: FriendAudio) => void;
}) {
  const panel = useRef<HTMLElement>(null);
  const [collapsed, setCollapsed] = useState(false);
  const [expanded, setExpanded] = useState(false);
  const { name, portrait } = AVATAR_CHARACTERS[character];
  const talking = view.turn !== 'off' && view.turn !== 'paused';
  const connection = linkState(avatar.link, avatar.reason);
  const speech = conversationState(view.turn, view.micMuted);
  const notice = enabled && available ? avatarNotice(avatar.link, avatar.reason) : null;
  const live = avatar.link === 'live' || avatar.link === 'reconnecting';
  const { video, audio: sound } = avatar;

  useEffect(() => {
    const changed = () => setExpanded(document.fullscreenElement === panel.current);
    document.addEventListener('fullscreenchange', changed);
    return () => document.removeEventListener('fullscreenchange', changed);
  }, []);

  const expand = () => {
    if (document.fullscreenElement) void document.exitFullscreen();
    // iPhones have no full screen for a page's own element: the panel stays as it is
    else void panel.current?.requestFullscreen?.().catch(() => undefined);
  };
  const micLabel = view.micMuted ? 'Unmute your microphone' : 'Mute your microphone';
  const soundLabel = audio.muted ? 'Turn the sound on' : 'Turn the sound off';

  return (
    <section ref={panel} aria-label={`${name}, ${role}`} data-testid="avatar-panel" className={`avatar-panel ${expanded ? 'avatar-panel-expanded' : ''}`}>
      <header className="avatar-header">
        <div className="min-w-0">
          <h2>{role}</h2>
          <p>
            {name} · speaks <span translate="no">{language}</span>
          </p>
        </div>
        <span data-testid="avatar-connection" data-state={connection} className="avatar-chip">
          <StateDot state={connection} />
          {AVATAR_STATE_LABELS[connection]}
        </span>
        <button type="button" onClick={() => setCollapsed(!collapsed)} aria-expanded={!collapsed} aria-label={collapsed ? 'Show the character' : 'Hide the character'} className="avatar-collapse">
          {collapsed ? <ChevronDown className="w-5 h-5" aria-hidden="true" /> : <ChevronUp className="w-5 h-5" aria-hidden="true" />}
        </button>
      </header>

      <div className={`avatar-body ${collapsed && !expanded ? 'avatar-body-collapsed' : ''}`}>
        <div className="avatar-stage" data-speaking={speech === 'speaking'}>
          <Image src={portrait} alt="" fill sizes="(min-width: 1024px) 40vw, 100vw" loading="eager" className={`avatar-portrait ${live ? 'opacity-0' : ''}`} />
          <video ref={video} playsInline muted aria-label={`${name}, live`} className={`avatar-video ${live ? 'opacity-100' : 'opacity-0'}`} />
          <audio ref={sound} />
          <span role="status" data-testid="avatar-state" data-state={speech} className={`avatar-state ${view.turn === 'off' ? 'invisible' : ''}`}>
            <StateDot state={speech} />
            {AVATAR_STATE_LABELS[speech]}
          </span>
        </div>

        {notice && <p role="alert" data-testid="avatar-notice" className="avatar-notice">{notice}</p>}

        <div className="avatar-controls">
          <button type="button" onClick={onMic} disabled={!talking || view.turn === 'connecting'} aria-pressed={view.micMuted} aria-label={micLabel} title={micLabel} className="avatar-control">
            {view.micMuted ? <MicOff className="w-5 h-5" aria-hidden="true" /> : <Mic className="w-5 h-5" aria-hidden="true" />}
          </button>
          <button type="button" onClick={() => onAudio({ ...audio, muted: !audio.muted })} aria-pressed={audio.muted} aria-label={soundLabel} title={soundLabel} className="avatar-control">
            {audio.muted ? <VolumeX className="w-5 h-5" aria-hidden="true" /> : <Volume2 className="w-5 h-5" aria-hidden="true" />}
          </button>
          <input
            type="range" min={0} max={100} step={5} value={audio.muted ? 0 : Math.round(audio.volume * 100)} aria-label="Volume"
            onChange={(e) => onAudio({ volume: Number(e.target.value) / 100, muted: Number(e.target.value) === 0 })}
          />
          {talking && enabled && available && view.turn !== 'connecting' && canReconnect(avatar.link, avatar.reason) && (
            <button type="button" onClick={onReconnect} className="practice-btn practice-btn-small">
              <RefreshCw className="w-4 h-4" aria-hidden="true" />
              Reconnect video
            </button>
          )}
          <button type="button" onClick={expand} aria-label={expanded ? 'Exit full screen' : 'Full screen'} title={expanded ? 'Exit full screen' : 'Full screen'} className="avatar-control ml-auto">
            {expanded ? <Minimize2 className="w-5 h-5" aria-hidden="true" /> : <Maximize2 className="w-5 h-5" aria-hidden="true" />}
          </button>
        </div>

        <label className="avatar-switch">
          <input type="checkbox" role="switch" checked={enabled ?? false} disabled={enabled === null} onChange={(e) => onEnabled(e.target.checked)} />
          <span>
            <strong>Enable Visual Conversations</strong>
            <small>
              {enabled && !available
                ? 'Live video isn\'t available right now. You can still talk.'
                : enabled
                  ? 'The character comes to life when you press Start Talking.'
                  : 'Voice only: you talk with a still picture.'}
            </small>
          </span>
        </label>
      </div>
    </section>
  );
}
