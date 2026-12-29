// The ElevenLabs agent's voice as 16 kHz PCM, for the live character (docs/ai-avatars.md). It only reads the audio the
// page is already receiving; nothing is recorded.
//
// The SDK's own onAudio leaves out the quiet moments, which would run the words together, so this reads the agent's
// WebRTC track itself, from the SDK's LiveKit room. That room isn't in the SDK's public types: ElevenLabs' client is
// pinned in package.json, and if an update takes it away the conversation simply goes on without live video.
import { openPcmTap } from '../scribeRecognizer';

const RATE = 16_000;
const CHUNK = 800; // 50 ms

type AgentTrack = { kind: string; mediaStreamTrack: MediaStreamTrack };
type AgentRoom = {
  remoteParticipants: Map<string, { identity: string; trackPublications: Map<string, { track?: AgentTrack }> }>;
  on(event: 'trackSubscribed', handler: (track: AgentTrack, publication: unknown, participant: { identity: string }) => void): unknown;
  off(event: 'trackSubscribed', handler: (...args: never[]) => void): unknown;
};

const roomOf = (conversation: unknown): AgentRoom | null => {
  const room = (conversation as { connection?: { getRoom?: () => AgentRoom } }).connection?.getRoom?.();
  return room?.remoteParticipants instanceof Map && typeof room.on === 'function' ? room : null;
};

// Calls onChunk with each 50 ms of the agent's voice, silence included. Null when it can't be read
export async function tapAgentAudio(
  conversation: unknown,
  context: AudioContext,
  onChunk: (pcm: Int16Array, level: number) => void
): Promise<{ close: () => void } | null> {
  const room = roomOf(conversation);
  if (!room || context.sampleRate < RATE || !context.audioWorklet) return null;
  let tap: Awaited<ReturnType<typeof openPcmTap>> | null = null;
  let closed = false;
  let current: MediaStreamTrack | null = null;
  const read = async (track: AgentTrack) => {
    if (closed || track.kind !== 'audio' || track.mediaStreamTrack === current) return;
    current = track.mediaStreamTrack;
    tap?.disconnect();
    const opened = await openPcmTap({ context, stream: new MediaStream([current]), sampleRate: RATE, chunk: CHUNK });
    if (closed || current !== track.mediaStreamTrack) return opened.disconnect();
    tap = opened;
    tap.node.port.onmessage = (event: MessageEvent<{ pcm: ArrayBuffer; level: number }>) =>
      onChunk(new Int16Array(event.data.pcm), event.data.level);
  };
  const subscribed = (track: AgentTrack, _publication: unknown, who: { identity: string }) => {
    if (who.identity.includes('agent')) void read(track).catch((error) => console.warn('Live character audio:', error));
  };
  room.on('trackSubscribed', subscribed);
  for (const who of room.remoteParticipants.values()) {
    if (!who.identity.includes('agent')) continue;
    for (const { track } of who.trackPublications.values()) if (track) await read(track);
  }
  return {
    close() {
      closed = true;
      room.off('trackSubscribed', subscribed);
      tap?.disconnect();
    },
  };
}
