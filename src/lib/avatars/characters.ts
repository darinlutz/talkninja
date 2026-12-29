// The Friend tab's live characters (docs/ai-avatars.md) and which one plays each kind of chat. The one place this is
// decided: the server picks the character, its Runway ID and its voice's gender from the kind of chat, and the page
// uses the same rule for the portrait. No imports but the scenarios, so the page, the server and the tests share it.
//
// Adding a character: an entry here (its environment variable, name, voice and portrait) and its kinds of chat.
import type { FriendScenario } from '../friendScenarios';

export const AVATAR_CHARACTERS = {
  young_lady: {
    name: 'Young Lady',
    gender: 'female',
    env: 'RUNWAY_YOUNG_LADY_CHARACTER_ID',
    portrait: '/avatars/young-lady.jpg',
    scenarios: ['cuteGirls'],
  },
  older_man: {
    name: 'Older Man',
    gender: 'male',
    env: 'RUNWAY_OLDER_MAN_CHARACTER_ID',
    portrait: '/avatars/older-man.jpg',
    scenarios: [],
  },
} as const satisfies Record<
  string,
  { name: string; gender: 'male' | 'female'; env: string; portrait: string; scenarios: readonly FriendScenario[] }
>;

export type AvatarCharacter = keyof typeof AVATAR_CHARACTERS;
export const AVATAR_CHARACTER_KEYS = Object.keys(AVATAR_CHARACTERS) as AvatarCharacter[];
// Plays every kind of chat no other character has, new ones included
export const DEFAULT_CHARACTER: AvatarCharacter = 'older_man';

export const isAvatarCharacter = (value: unknown): value is AvatarCharacter =>
  (AVATAR_CHARACTER_KEYS as readonly unknown[]).includes(value);

// Compares the kind of chat's own identifier, never its (translated) label
export function characterForScenario(scenario: unknown): AvatarCharacter {
  return (
    AVATAR_CHARACTER_KEYS.find((key) => (AVATAR_CHARACTERS[key].scenarios as readonly unknown[]).includes(scenario)) ?? DEFAULT_CHARACTER
  );
}
