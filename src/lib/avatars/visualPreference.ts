import type { FriendScenario } from '../friendScenarios';
import { characterForScenario, type AvatarCharacter } from './characters';

export type VisualOffer = { enabled: boolean; characters: Record<AvatarCharacter, boolean> };

// One per Language page. A slow tab-open response must never replace the newer
// Start Talking result or undo a switch changed while the microphone prompt was open.
export class VisualPreference {
  private request = 0;
  private choice: boolean | null = null;
  private offer: VisualOffer | null = null;

  choose(enabled: boolean) {
    this.choice = enabled;
  }

  available(scene: FriendScenario) {
    return Boolean(this.offer && (this.choice ?? this.offer.enabled) && this.offer.characters[characterForScenario(scene)]);
  }

  invalidate() {
    this.request++;
    this.offer = null;
  }

  async refresh(show: (offer: VisualOffer) => void, load = fetch): Promise<void> {
    const request = ++this.request;
    try {
      const response = await load('/api/avatars/preference', { cache: 'no-store', signal: AbortSignal.timeout(4000) });
      const offer = response.ok ? await response.json() : null;
      if (request !== this.request || !offer?.characters || typeof offer.enabled !== 'boolean') return;
      this.offer = offer;
      show({ ...offer, enabled: this.choice ?? offer.enabled });
    } catch {
      // A failed first lookup leaves voice available. The session route rechecks access.
    }
  }
}
