// Finds where the character's speech starts and ends in the ElevenLabs agent's audio track (docs/ai-avatars.md), which
// is a continuous stream with silence between replies. Runway's worker needs each piece of speech as one stream with an
// end. Pure, fed 50 ms chunks with their loudness (0 to 1).

export type GateEvent = 'quiet' | 'start' | 'more' | 'end';

// The track is digitally silent between replies, so anything above this is the voice
const LOUD = 0.004;
// Kept from before the first loud chunk, so a soft first consonant isn't lost
const PRE_ROLL = 2;
// A slow voice pauses between sentences; only a longer quiet than this ends a piece of speech
const END_CHUNKS = 14;
// After an interruption, the agent's fade-out is ignored until it has been quiet this long
const SETTLED_CHUNKS = 3;

export class SpeechGate {
  private open = false;
  private quiet = 0;
  private skip = 0;
  private before: Int16Array[] = [];

  get speaking(): boolean {
    return this.open;
  }

  // The chunks to send now, and what happened
  push(pcm: Int16Array, level: number): { event: GateEvent; chunks: Int16Array[] } {
    const loud = level > LOUD;
    this.quiet = loud ? 0 : this.quiet + 1;
    if (this.skip) {
      if (this.quiet < this.skip) return { event: 'quiet', chunks: [] };
      this.skip = 0;
    }
    if (this.open) {
      if (this.quiet < END_CHUNKS) return { event: 'more', chunks: [pcm] };
      this.open = false;
      return { event: 'end', chunks: [] };
    }
    if (loud) {
      this.open = true;
      const chunks = [...this.before.splice(0), pcm];
      return { event: 'start', chunks };
    }
    this.before.push(pcm);
    if (this.before.length > PRE_ROLL) this.before.shift();
    return { event: 'quiet', chunks: [] };
  }

  // Drops what's being said. wholeReply: also what follows, until a quiet as long as between replies (the Interrupt
  // button, as the agent itself carries on); otherwise just its last moment (the agent was interrupted and stops)
  drop(wholeReply: boolean) {
    this.open = false;
    this.before = [];
    this.quiet = 0;
    this.skip = wholeReply ? END_CHUNKS : SETTLED_CHUNKS;
  }
}
