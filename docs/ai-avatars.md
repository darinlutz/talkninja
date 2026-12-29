# Live characters: the Friend tab's Visual Conversations

Beside the Friend tab's chat, an animated, lip-synchronized Runway character speaks for the AI Friend. Ported from RacingCoach's AI Coach (`../racingcoach/docs/ai-avatars.md`), with no dependency on it.

## Who plays what

`src/lib/avatars/characters.ts` is the only place this is decided. The server uses it for the Runway character and the agent's voice, the page for the portrait. It compares the kind of chat's identifier, never its label; a request can't name a character.

| Kind of chat | Character | Voice |
| --- | --- | --- |
| `cuteGirls` (Talking to cute girls) | Young Lady (`RUNWAY_YOUNG_LADY_CHARACTER_ID`) | the language's female one |
| `orderingFood`, `souvenirs`, anything new or unknown | Older Man (`RUNWAY_OLDER_MAN_CHARACTER_ID`) | the language's male one |

**Another character**: an entry there (name, voice, environment variable, portrait in `public/avatars/`) with its kinds of chat. Everything else follows.

## How it's connected

```
learner's mic ─► ElevenLabs agent (the same one, unchanged) ─► its voice, WebRTC
                                                                  │ read in the browser (agentAudio.ts), playback silent
                                                          16 kHz PCM, as it's spoken
                                                                  │ lk.audio_stream
                                                          private LiveKit room ─► Runway worker
                                                                  ▲                  │
                                              panel's <video>/<audio> └── synchronized video + audio
```

RacingCoach's Coach has a whole answer's audio before it speaks; here the agent's voice arrives live, so it's **streamed** (`speechGate.ts` finds where each piece of speech starts and ends). Runway's own ElevenLabs integration isn't used: it takes over the microphone and transcript, and leaves out the scene, difficulty, vocabulary, corrections and Pause/Resume.

One brain, one microphone, one audible voice: `agentVoice.ts` sends each piece of speech to the character *or* lets ElevenLabs' playback be heard, never both. If the character fails mid-sentence, the rest is heard from ElevenLabs at once.

Interrupting is the agent's own barge-in: its `interruption` event mutes the character immediately and clears what Runway had left (`lk.clear_buffer`).

The conversation waits up to 9 s from the press for the first video frame, so the character is seen saying the first line; after that it starts by voice.

`@elevenlabs/client` is pinned: the agent's track comes from its LiveKit room, which isn't in its public types. If an update removes it, conversations carry on by voice (`unsupported`).

## Lifecycle and cost

- Nothing starts by visiting the page. A session starts only from Start Talking, Resume, a confirmed switch, or Reconnect video, after the microphone is allowed.
- It ends with End, Pause, the Enable Visual Conversations switch, 90 s of quiet, its longest time, leaving or refreshing the page (`sendBeacon`), another tab starting one, or account deletion. A browser silent for 50 s is ended by the sweep (every 20 s in production, and before each start).
- Always ended by **cancelling** at Runway and deleting its conversation: a session Runway ends itself leaves a video recording. What couldn't be cleared is retried for 7 days.
- Another kind of chat during a conversation asks first. A different character ends the session and starts the other; the same character keeps its session. Either way it's a new ElevenLabs conversation (one agent conversation has one scene), and the chat stays on the page.
- One session per account, and a number at once for the site, taken under a database lock.
- Price (`gwm1_avatars`): 2 credits to start and 2 per 6 s at $0.01, about $0.20 a minute; kept in the settings. Costs shown are **estimates**: Runway reports none per session (`provider_cost_usd` stays empty). RacingCoach's matched its credit balance.

## Daily spending

`SPEND_ALERT_DAILY_USD` and `SPEND_CEILING_DAILY_USD`, or the Admin page's amounts, by UTC day. Counted: cloud AI at the AI Gateway's recorded cost, and live characters' estimates. Not counted: ElevenLabs and text to speech, whose cost isn't recorded per call.

- **Alert**: recorded in `"SpendEvents"`, shown in AI Management, emailed to the owner, once a day. Nothing stops.
- **Ceiling**: the same, and no character starts; running ones end within 15 s and the conversation carries on by voice. Back by itself at midnight UTC. (RacingCoach's ceiling switches off *all* paid services until the owner turns them back on.)
- Running sessions count at the most they can still cost, under the same lock, so sessions starting together can't pass the ceiling; near it, the last one is shorter.

## Admin

AI Management > **Live Characters**: availability, sessions, minutes, costs, latencies, errors, each character with a free connection test, breakdowns (character, user, language, conversation type, tier) by date, and the settings (`"SiteSettings"` `ai_avatars`). The voice-only fallback can't be turned off.

## Environment

`RUNWAY_API_KEY`, `RUNWAY_YOUNG_LADY_CHARACTER_ID`, `RUNWAY_OLDER_MAN_CHARACTER_ID`, `LIVEKIT_URL`, `LIVEKIT_API_KEY`, `LIVEKIT_API_SECRET`: with any missing, conversations are by voice. `LIVE_CHARACTER_JOBS=on` runs the sweep and the spending check outside production, `off` stops them.

## Privacy

Runway and LiveKit get the AI Friend's speech and nothing about the learner. The browser's LiveKit token is for its own room, 5 minutes to join, and can't publish a microphone. `"AvatarSessions"` holds times, counts and costs, never audio, video or words; exported, 400 days, deleted with the account.

## Tests

`npm run test:avatars` (pure rules, the browser session with a stand-in room, source guards) and `npm run test:avatars:db` (a throwaway local Postgres, stand-ins for Runway and LiveKit). Neither calls a paid service.
