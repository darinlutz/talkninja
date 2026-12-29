// What the character panel shows, from what's really happening (docs/ai-avatars.md), ported from RacingCoach. Pure: the
// browser and the Node tests share it.

// The connection to the character. 'refused' is the server's answer (the reason beside it); 'failed' is a connection
// that broke; 'over' is one that ended by itself (idle, its longest time, the day's budget, switched off)
export type AvatarLink = 'off' | 'connecting' | 'live' | 'reconnecting' | 'failed' | 'refused' | 'over';
// Where the conversation is, as the conversation itself reports it
export type AvatarTurn = 'off' | 'connecting' | 'paused' | 'listening' | 'thinking' | 'speaking' | 'interrupted';

export type AvatarState =
  | 'disconnected' | 'connecting' | 'ready' | 'paused' | 'listening' | 'thinking' | 'speaking' | 'interrupted' | 'muted' | 'reconnecting' | 'error' | 'budget';

export const AVATAR_STATE_LABELS: Record<AvatarState, string> = {
  disconnected: 'Disconnected',
  connecting: 'Connecting',
  ready: 'Connected',
  paused: 'Paused',
  listening: 'Listening',
  thinking: 'Thinking',
  speaking: 'Speaking',
  interrupted: 'Interrupted',
  muted: 'Muted',
  reconnecting: 'Reconnecting',
  error: 'Voice only',
  budget: 'Daily limit reached',
};

// The status chip: the character's own connection
export function linkState(link: AvatarLink, reason: string | null): AvatarState {
  switch (link) {
    case 'connecting': return 'connecting';
    case 'live': return 'ready';
    case 'reconnecting': return 'reconnecting';
    case 'failed': return 'error';
    case 'refused':
    case 'over': return reason === 'budget' ? 'budget' : link === 'refused' ? 'error' : 'disconnected';
    default: return 'disconnected';
  }
}

// The conversation's state. The learner's mute only shows while it's their turn: muted, the character can still speak
export function conversationState(turn: AvatarTurn, muted: boolean): AvatarState {
  if (turn === 'off') return 'disconnected';
  return turn === 'listening' && muted ? 'muted' : turn;
}

// Why the portrait stands in for the live video, in words for the learner; null when there's nothing to say
export function avatarNotice(link: AvatarLink, reason: string | null): string | null {
  if (link === 'failed') return 'The live video was lost. Your conversation carries on by voice.';
  if (link !== 'refused' && link !== 'over') return null;
  switch (reason) {
    case 'busy': return 'Every live video is in use right now. Your conversation carries on by voice.';
    case 'budget': return 'Live video has reached its limit for today and will be back tomorrow. Your conversation carries on by voice.';
    case 'idle': return 'The live video stopped because it was quiet.';
    case 'timeUp': return 'The live video reached its longest time. Your conversation carries on by voice.';
    default: return 'Live video isn\'t available right now. Your conversation carries on by voice.';
  }
}

// Whether trying again could help
export const canReconnect = (link: AvatarLink, reason: string | null): boolean =>
  link === 'off' || link === 'failed' || ((link === 'over' || link === 'refused') && !['budget', 'off', 'stopped', 'notConfigured', 'notIncluded'].includes(reason ?? ''));
