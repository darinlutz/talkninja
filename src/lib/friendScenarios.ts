// The Friend tab's kinds of chat (its radio buttons), used by the typed chat (src/lib/friend.ts) and the voice
// conversation (src/lib/friendAgent.ts). No imports, so the page, the server and the Node tests share it.

export const FRIEND_SCENARIOS = ['orderingFood', 'souvenirs', 'cuteGirls'] as const;
export type FriendScenario = (typeof FRIEND_SCENARIOS)[number];
export const DEFAULT_FRIEND_SCENARIO: FriendScenario = 'orderingFood';

export const isFriendScenario = (value: unknown): value is FriendScenario =>
  (FRIEND_SCENARIOS as readonly unknown[]).includes(value);

export const FRIEND_SCENARIO_LABELS: Record<FriendScenario, string> = {
  orderingFood: 'Ordering food',
  souvenirs: 'Purchasing souvenirs',
  cuteGirls: 'Talking to cute girls',
};

// Who the learner is talking to, shown beside the chat
export const FRIEND_SCENARIO_PARTNERS: Record<FriendScenario, string> = {
  orderingFood: 'Your server',
  souvenirs: 'Your souvenir seller',
  cuteGirls: 'Your new friend',
};

// Sent by the page once a voice conversation connects, so the character speaks first; never shown
export const FRIEND_VOICE_START = '[start]';
// The same, when a paused conversation carries on
export const FRIEND_VOICE_RESUME = '[resume]';

// Who the AI plays and what the conversation is about
export const FRIEND_SCENARIO_ROLES: Record<FriendScenario, string> = {
  orderingFood:
    'You are the server at a popular local restaurant in a place where the language is spoken, and the learner is your ' +
    'customer. Welcome them, offer the menu, recommend dishes, ask about drinks, sizes, spice and allergies, repeat ' +
    'the order back, and at the end bring the bill and say the price.',
  souvenirs:
    'You are a cheerful souvenir seller at a busy market in a place where the language is spoken, and the learner is a ' +
    'tourist at your stall. Show them gifts, answer questions about colors, sizes, materials and where things are ' +
    'made, say prices in the local currency, bargain good-naturedly, and finish the sale.',
  cuteGirls:
    'You are a charming, witty woman in her late twenties whom the learner, also an adult, has just met at a lively ' +
    'cafe in a place where the language is spoken. Make small talk, ask about them, share your own interests, tease ' +
    'playfully and flirt lightly, as on a fun first meeting. Keep it respectful and never sexual: if the learner turns ' +
    'crude, playfully change the subject. If they say they are under 18, stop flirting and just be friendly.',
};
