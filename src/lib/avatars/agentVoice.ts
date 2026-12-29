// Decides where the ElevenLabs agent's voice is heard: through the live character, or straight from ElevenLabs
// (docs/ai-avatars.md). Never both. The choice is made as each piece of speech starts, so nothing changes mid-word,
// except when the character fails: then the rest is heard directly at once. No browser APIs, so the tests run it.
import type { AvatarSession, SpeechStream } from './avatarSession';
import { SpeechGate } from './speechGate';

export type AgentVoiceEvents = {
  // Whether ElevenLabs' own playback is audible
  setDirect: (audible: boolean) => void;
  // The learner hears the character start, or it has finished
  onSpeaking: (speaking: boolean) => void;
};

export class AgentVoice {
  private gate = new SpeechGate();
  private stream: SpeechStream | null = null;
  private route: 'direct' | 'avatar' = 'direct';
  // The Interrupt button without a character: ElevenLabs' playback is off until the reply is over
  private silenced = false;
  private avatar: () => AvatarSession | null;
  private events: AgentVoiceEvents;

  constructor(avatar: () => AvatarSession | null, events: AgentVoiceEvents) {
    this.avatar = avatar;
    this.events = events;
  }

  get throughAvatar(): boolean {
    return this.route === 'avatar';
  }

  private apply() {
    this.events.setDirect(this.route === 'direct' && !this.silenced);
  }

  // The character came, went, or failed
  refresh() {
    const live = this.avatar()?.live ?? false;
    if (live && !this.gate.speaking) this.route = 'avatar';
    if (!live) {
      this.route = 'direct';
      this.stream = null;
    }
    this.apply();
  }

  // One chunk of the agent's track
  push(pcm: Int16Array, level: number) {
    const { event, chunks } = this.gate.push(pcm, level);
    if (event === 'start') {
      this.silenced = false;
      this.refresh();
      const session = this.route === 'avatar' ? this.avatar() : null;
      if (session) {
        const stream = session.speak({
          onStart: () => this.events.onSpeaking(true),
          onEnd: (outcome) => {
            if (this.stream === stream) this.stream = null;
            if (outcome === 'failed') {
              // What's left of it is heard from ElevenLabs
              this.route = 'direct';
              this.apply();
              this.events.onSpeaking(this.gate.speaking);
            } else if (!session.speaking) this.events.onSpeaking(false);
          },
        });
        this.stream = stream;
      } else this.events.onSpeaking(true);
    }
    for (const chunk of chunks) this.stream?.write(chunk);
    if (event === 'end') {
      this.stream?.close();
      this.stream = null;
      if (this.route === 'direct') this.events.onSpeaking(false);
      this.silenced = false;
      this.refresh();
    }
  }

  // The learner talked over it: ElevenLabs has stopped the agent; the character has up to a second still to say
  interrupted() {
    this.cut(false);
  }
  // The Interrupt button: the agent doesn't know, so the rest of its reply is dropped here
  silence() {
    this.silenced = true;
    this.cut(true);
  }
  private cut(wholeReply: boolean) {
    this.gate.drop(wholeReply);
    this.stream = null;
    this.avatar()?.interrupt();
    this.apply();
    this.events.onSpeaking(false);
  }
}
