// One live character session in the browser (docs/ai-avatars.md), ported from RacingCoach: joins its private LiveKit room,
// sends the speech the ElevenLabs agent is making as it's made, and shows the character's audio and video. It knows
// nothing of what's said or which character it is. No React here; useAvatar.ts wraps it.
//
// The room protocol is LiveKit's avatar one, which Runway's worker speaks: speech as a byte stream on lk.audio_stream,
// lk.clear_buffer to stop it, and lk.playback_started / lk.playback_finished back from the worker.
import type { FriendScenario } from '../friendScenarios';
import type { Language } from '../languages';
import type { AvatarLink } from './view';

export const SPEECH_RATE = 16_000;
const AUDIO_TOPIC = 'lk.audio_stream';
// Runway's video has taken 7 to 8 s to arrive; past this something is wrong
const START_TIMEOUT_MS = 25_000;
// The worker has said it started within 0.1 s of getting speech; without it by now ElevenLabs is heard instead
const PLAYBACK_TIMEOUT_MS = 3_000;
const HEARTBEAT_MS = 15_000;
// The worker answers clear_buffer well within this (0.6 s measured)
const CLEAR_TIMEOUT_MS = 800;

export type SpeechOutcome = 'finished' | 'interrupted' | 'failed';
export type EndReason =
  | 'user' | 'disabled' | 'idle' | 'timeUp' | 'pageClosed' | 'connection' | 'startTimeout' | 'conversationEnded' | 'reconnect'
  | 'switched' | 'budget' | 'stopped' | 'unsupported';
type ErrorCode = 'connection' | 'startTimeout' | 'unsupported';

// Speech being sent as it's made
export type SpeechStream = { write: (pcm: Int16Array) => void; close: () => void };
export type SpeechHandlers = { onStart: () => void; onEnd: (outcome: SpeechOutcome) => void };

export type AvatarMedia = { video: HTMLVideoElement; audio: HTMLAudioElement };

// The parts of livekit-client's Room used here, so a test can stand in for it
export type RoomLike = {
  canPlaybackAudio?: boolean;
  connect(url: string, token: string): Promise<void>;
  disconnect(): Promise<void>;
  on(event: string, handler: (...args: never[]) => void): unknown;
  registerRpcMethod(method: string, handler: (data: { payload: string }) => Promise<string>): void;
  localParticipant: {
    streamBytes(options: object): Promise<{ write(chunk: Uint8Array): Promise<void>; close(): Promise<void> }>;
    performRpc(options: { destinationIdentity: string; method: string; payload: string }): Promise<string>;
  };
};
type TrackLike = { kind: string; attach(element: HTMLMediaElement): unknown; detach(): unknown };

export type AvatarSessionDeps = {
  createRoom: () => Promise<RoomLike>;
  fetch: typeof fetch;
  beacon: (url: string, body: string) => boolean;
  now: () => number;
};

const browserDeps: AvatarSessionDeps = {
  // Loaded only when a session starts
  createRoom: async () => {
    const { Room } = await import('livekit-client');
    return new Room({ adaptiveStream: false, dynacast: false }) as unknown as RoomLike;
  },
  fetch: (...args) => fetch(...args),
  beacon: (url, body) => navigator.sendBeacon(url, new Blob([body], { type: 'application/json' })),
  now: () => performance.now(),
};

type Speech = {
  startedAt: number | null;
  handlers: SpeechHandlers;
  timer: ReturnType<typeof setTimeout>;
};
type Writer = { write(chunk: Uint8Array): Promise<void>; close(): Promise<void> };

export class AvatarSession {
  link: AvatarLink = 'off';
  refusal: string | null = null;

  private id: string | null = null;
  private room: RoomLike | null = null;
  private avatarIdentity = '';
  // Oldest first: a new reply can start while the last one's end is still being said
  private speeches: Speech[] = [];
  private run = 0;
  private startedAt = 0;
  private timers: ReturnType<typeof setTimeout>[] = [];
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private lastActivity = 0;
  private userMuted = false;
  private hushed = false;
  private report = { initMs: null as number | null, replies: 0, interruptions: 0, responseMs: [] as number[], conversationId: null as string | null, scenario: null as FriendScenario | null };

  private media: AvatarMedia;
  private onChange: () => void;
  private deps: AvatarSessionDeps;
  constructor(media: AvatarMedia, onChange: () => void, deps: AvatarSessionDeps = browserDeps) {
    this.media = media;
    this.onChange = onChange;
    this.deps = deps;
  }

  get live(): boolean {
    return this.link === 'live';
  }
  uses(video: HTMLVideoElement): boolean {
    return this.media.video === video;
  }
  // Something is being said, or about to be
  get speaking(): boolean {
    return this.speeches.length > 0;
  }

  private set(link: AvatarLink, refusal: string | null = null) {
    if (this.link === link && this.refusal === refusal) return;
    this.link = link;
    this.refusal = refusal;
    this.onChange();
  }

  // Billing starts with this, so only the learner's own click may lead to it
  async start(chat: { scenario: FriendScenario; language: Language }): Promise<void> {
    if (this.link === 'connecting' || this.link === 'live' || this.link === 'reconnecting') return;
    const run = ++this.run;
    const current = () => this.run === run;
    this.startedAt = this.lastActivity = this.deps.now();
    this.report = { initMs: null, replies: 0, interruptions: 0, responseMs: [], conversationId: null, scenario: chat.scenario };
    this.set('connecting');
    try {
      const [response, room] = await Promise.all([
        this.deps.fetch('/api/avatars/session', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify(chat),
        }),
        this.deps.createRoom(),
      ]);
      const body = await response.json().catch(() => null);
      if (!response.ok) {
        if (current()) this.set('refused', typeof body?.reason === 'string' ? body.reason : 'unavailable');
        return;
      }
      // The learner hung up while Runway was starting it
      if (!current()) return void (await this.tell(body.id, { end: 'user' }));
      this.id = body.id;
      this.room = room;
      this.avatarIdentity = body.connection.avatarIdentity;
      this.listen(room, current);
      this.timers.push(
        setTimeout(() => current() && this.link === 'connecting' && this.fail('startTimeout'), START_TIMEOUT_MS),
        // Just before Runway's own limit, as a session that runs into it leaves a recording there
        setTimeout(() => current() && this.stop('timeUp', 'over', 'timeUp'), Math.max(10, body.maxSeconds - 8) * 1000)
      );
      this.heartbeat = setInterval(() => void this.beat(body.idleSeconds), HEARTBEAT_MS);
      await room.connect(body.connection.url, body.connection.token);
    } catch {
      if (current()) this.fail('connection');
    }
  }

  private listen(room: RoomLike, current: () => boolean) {
    room.registerRpcMethod('lk.playback_started', async () => {
      if (!current()) return 'ok';
      // From speech dropped before it had started
      if (this.clearing && this.staleStart) {
        this.staleStart = false;
        return 'ok';
      }
      const speech = this.speeches.find((s) => s.startedAt === null);
      if (speech) {
        this.cleared();
        clearTimeout(speech.timer);
        speech.startedAt = this.deps.now();
        this.hush(false);
        speech.handlers.onStart();
      }
      return 'ok';
    });
    room.registerRpcMethod('lk.playback_finished', async () => {
      // The answer to clear_buffer, or left over from speech already given up on, finishes no speech that's playing
      if (!current()) return 'ok';
      if (this.clearing) this.cleared();
      else if (this.speeches[0]?.startedAt != null) this.settle(this.speeches[0], 'finished');
      return 'ok';
    });
    const on = room.on.bind(room) as (event: string, handler: (...args: never[]) => void) => void;
    on('trackSubscribed', ((track: TrackLike) => {
      if (!current()) return;
      const { video, audio } = this.media;
      if (track.kind === 'audio') {
        track.attach(audio);
        // After attaching, which unmutes it: quiet until the first speech
        this.hush(true);
        return;
      }
      if (track.kind !== 'video') return;
      const shown = () => {
        if (!current() || this.link !== 'connecting') return;
        this.report.initMs = Math.round(this.deps.now() - this.startedAt);
        this.set('live');
        void this.tell(this.id!, {});
      };
      // Live is the first frame on screen, not a message that it's coming
      video.addEventListener('loadeddata', shown, { once: true });
      track.attach(video);
    }) as never);
    // A browser that won't play the character's audio: ElevenLabs is heard instead
    on('audioPlaybackChanged', (() => current() && room.canPlaybackAudio === false && this.fail('connection')) as never);
    on('reconnecting', (() => {
      if (!current() || this.link !== 'live') return;
      // What was being said carries on without the avatar
      this.set('reconnecting');
      this.settleAll('failed');
    }) as never);
    on('reconnected', (() => current() && this.link === 'reconnecting' && this.set('live')) as never);
    on('disconnected', (() => current() && this.fail('connection')) as never);
    on('participantDisconnected', ((who: { identity: string }) => {
      if (current() && who.identity === this.avatarIdentity) this.fail('connection');
    }) as never);
  }

  // Starts a piece of 16 kHz mono speech, sent as it's written. Chunks written before the stream opens wait for it
  speak(handlers: SpeechHandlers): SpeechStream {
    const room = this.room;
    if (!this.live || !room) {
      queueMicrotask(() => handlers.onEnd('failed'));
      return { write: () => undefined, close: () => undefined };
    }
    const speech: Speech = { startedAt: null, handlers, timer: setTimeout(() => this.giveUp(speech), PLAYBACK_TIMEOUT_MS) };
    // Behind another, it starts when that one has finished
    if (this.speeches.length) clearTimeout(speech.timer);
    this.speeches.push(speech);
    const current = () => this.speeches.includes(speech);
    // Whatever happens, the stream is closed: the worker reads one at a time, and would wait for the end of it
    let work: Promise<unknown> = room.localParticipant.streamBytes({
      name: `speech-${Math.round(this.deps.now())}`,
      topic: AUDIO_TOPIC,
      destinationIdentities: [this.avatarIdentity],
      attributes: { sample_rate: String(SPEECH_RATE), num_channels: '1' },
    });
    const writer = work as Promise<Writer>;
    let closed = false;
    const queue = (step: (w: Writer) => Promise<void>) => {
      work = work.then(async () => step(await writer)).catch(() => current() && this.giveUp(speech));
    };
    const close = () => {
      if (closed) return;
      closed = true;
      queue((w) => w.close());
    };
    this.closers.set(speech, close);
    return {
      write: (pcm) => {
        if (closed) return;
        const bytes = new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength).slice();
        queue((w) => w.write(bytes));
      },
      close,
    };
  }
  private closers = new Map<Speech, () => void>();

  // Quiet at once: the element is muted here, as Runway takes about 0.6 s to drain what it had already made
  interrupt() {
    if (!this.speeches.length) return;
    this.report.interruptions++;
    this.hush(true);
    this.clearBuffer();
    this.settleAll('interrupted');
  }

  private giveUp(speech: Speech) {
    if (!this.speeches.includes(speech)) return;
    this.hush(true);
    this.clearBuffer();
    this.settleAll('failed');
  }
  // Until the worker says it has stopped, a finish is about speech already dropped
  private staleStart = false;
  private clearing: ReturnType<typeof setTimeout> | null = null;
  private clearBuffer() {
    if (this.clearing) clearTimeout(this.clearing);
    this.staleStart = this.speeches.some((s) => s.startedAt === null);
    this.clearing = setTimeout(() => this.cleared(), CLEAR_TIMEOUT_MS);
    void this.room?.localParticipant
      .performRpc({ destinationIdentity: this.avatarIdentity, method: 'lk.clear_buffer', payload: '' })
      .catch(() => undefined);
  }
  private cleared() {
    if (this.clearing) clearTimeout(this.clearing);
    this.clearing = null;
  }
  private settle(speech: Speech, outcome: SpeechOutcome) {
    this.speeches = this.speeches.filter((s) => s !== speech);
    clearTimeout(speech.timer);
    this.closers.get(speech)?.();
    this.closers.delete(speech);
    // The next one's turn to start
    const next = this.speeches[0];
    if (next && next.startedAt === null) next.timer = setTimeout(() => this.giveUp(next), PLAYBACK_TIMEOUT_MS);
    speech.handlers.onEnd(outcome);
  }
  private settleAll(outcome: SpeechOutcome) {
    for (const speech of this.speeches.splice(0)) this.settle(speech, outcome);
  }

  setVolume(volume: number, muted: boolean) {
    this.media.audio.volume = volume;
    this.userMuted = muted;
    this.media.audio.muted = this.hushed || muted;
  }
  private hush(on: boolean) {
    this.hushed = on;
    this.media.audio.muted = on || this.userMuted;
  }

  // The conversation moved on: what keeps the idle limit away
  active() {
    this.lastActivity = this.deps.now();
  }
  // The ElevenLabs conversation it speaks for, and the kind of chat now
  describe(about: { conversationId: string; scenario: FriendScenario }) {
    Object.assign(this.report, about);
  }
  // Heard this long after the learner's words were understood; null when it wasn't answering them
  countReply(responseMs: number | null) {
    this.report.replies++;
    if (responseMs !== null) this.report.responseMs.push(Math.round(responseMs));
  }

  private async beat(idleSeconds: number) {
    if (!this.id) return;
    if (this.deps.now() - this.lastActivity > idleSeconds * 1000) return this.stop('idle', 'over', 'idle');
    const run = this.run;
    const answer = await this.tell(this.id, {});
    if (this.run === run && answer?.stop) this.stop(answer.stop === 'over' ? 'conversationEnded' : answer.stop, 'over', answer.stop);
  }

  private body(extra: { end?: EndReason; errorCode?: ErrorCode }) {
    const { initMs, replies, interruptions, conversationId, scenario } = this.report;
    const report = {
      live: initMs !== null, initMs, replies, interruptions, conversationId, scenario,
      // Each latency is sent once
      responseMs: this.report.responseMs.splice(0, 20), errorCode: extra.errorCode ?? null,
    };
    return JSON.stringify({ report, ...(extra.end ? { end: extra.end } : {}) });
  }
  private async tell(id: string, extra: { end?: EndReason; errorCode?: ErrorCode }): Promise<{ stop?: 'over' | 'stopped' | 'budget' | null } | undefined> {
    try {
      const response = await this.deps.fetch(`/api/avatars/session/${id}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: this.body(extra), keepalive: true,
      });
      return response.ok ? await response.json() : undefined;
    } catch {
      // The server's sweep ends a session it stops hearing from
      return undefined;
    }
  }

  fail(code: ErrorCode) {
    this.stop(code, 'failed', null, code);
  }

  // Ends the session everywhere. Safe to call at any time and more than once
  stop(reason: EndReason, link: AvatarLink = 'off', why: string | null = null, errorCode?: ErrorCode) {
    this.run++;
    this.timers.splice(0).forEach(clearTimeout);
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
    const { id, room } = this;
    this.id = null;
    this.room = null;
    this.cleared();
    this.hush(true);
    if (id) {
      const url = `/api/avatars/session/${id}`;
      if (reason !== 'pageClosed' || !this.deps.beacon(url, this.body({ end: reason, errorCode }))) void this.tell(id, { end: reason, errorCode });
    }
    void room?.disconnect().catch(() => undefined);
    if (room) for (const element of [this.media.video, this.media.audio]) element.srcObject = null;
    // Last, so whoever was waiting for the speech sees the session as it now is
    this.set(link, why);
    this.settleAll('failed');
  }
}
