'use client';

import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { characterForScenario } from '@/lib/avatars/characters';
import { FRIEND_SCENARIO_LABELS, type FriendScenario } from '@/lib/friendScenarios';

// Asks before another kind of chat ends the conversation that's going on (docs/ai-avatars.md)
export default function SwitchChatDialog({ from, to, onConfirm, onCancel }: {
  from: FriendScenario;
  to: FriendScenario | null;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const newCharacter = to !== null && characterForScenario(to) !== characterForScenario(from);
  return (
    <Dialog open={to !== null} onOpenChange={(open) => !open && onCancel()}>
      <DialogContent className="landing practice-dialog">
        <DialogHeader>
          <DialogTitle>Switch to “{to && FRIEND_SCENARIO_LABELS[to]}”?</DialogTitle>
          <DialogDescription>
            {newCharacter
              ? 'Someone else plays this one, so we have to hang up and connect you to them.'
              : 'The same person plays this one, but we have to start a new conversation.'}{' '}
            What you&apos;ve both said stays on the page. It counts as another voice conversation.
          </DialogDescription>
        </DialogHeader>
        <DialogFooter className="gap-2">
          <button type="button" onClick={onCancel} className="practice-btn-ghost">Keep talking</button>
          <button type="button" onClick={onConfirm} className="practice-btn">Switch</button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
