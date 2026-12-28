import { Annotation, StateGraph, START, END } from '@langchain/langgraph';
import { ChatPromptTemplate, MessagesPlaceholder } from '@langchain/core/prompts';
import { AIMessage, BaseMessage, HumanMessage } from '@langchain/core/messages';
import { chatModel } from './aiModels';
import { Difficulty, fetchVocabulary, VocabEntry } from './language';
import { Language } from './translate';
import { difficultyGuide, MAX_READING_TEST_DIFFICULTY } from './readingTest';
import { FRIEND_SCENARIO_ROLES, type FriendScenario } from './friendScenarios';

export interface ChatMessage {
  role: 'user' | 'assistant';
  content: string;
}

// Pre-made example sentences are excluded so the friend asks about vocabulary
// words rather than quizzing on sentences the user already has memorized.
const EXCLUDED_CATEGORY = 'SENTENCES';
const MAX_VOCAB_WORDS = 40;
// Short, simple questions until the user picks a level
export const DEFAULT_FRIEND_DIFFICULTY = 3;

// Questions follow the same 1-8 scale as the test tabs' sentences
export function difficultyInstructions(difficulty: Difficulty): string {
  return (
    `Write every question at difficulty level ${difficulty}/${MAX_READING_TEST_DIFFICULTY} ` +
    `(1 = very easy, ${MAX_READING_TEST_DIFFICULTY} = very hard): ${difficultyGuide(difficulty)}`
  );
}

function sampleVocabulary(entries: VocabEntry[]): VocabEntry[] {
  const pool = entries.filter((entry) => entry.category !== EXCLUDED_CATEGORY);
  const shuffled = [...pool].sort(() => Math.random() - 0.5);
  return shuffled.slice(0, MAX_VOCAB_WORDS);
}

function formatVocabularyForPrompt(entries: VocabEntry[]): string {
  return entries.map((entry) => `${entry.vietnamese} (${entry.english})`).join(', ');
}

// The learner's words for a voice conversation (src/lib/friendAgent.ts). The sheet pairs English with Vietnamese, so
// for other languages only the English side says which words they're studying.
export async function conversationVocabulary(language: Language): Promise<string> {
  const words = sampleVocabulary(await fetchVocabulary());
  return language === 'Vietnamese' ? formatVocabularyForPrompt(words) : words.map((entry) => entry.english).join(', ');
}

// Without a scenario (a page loaded before the radio buttons), a pen pal who asks about different topics
const PEN_PAL =
  'You are a friendly pen pal. Ask the user questions, and after each reply ask a new question on a different topic.';

const promptTemplate = ChatPromptTemplate.fromMessages([
  [
    'system',
    'You are helping the user practice conversational {language} by playing this part: {role}\n\nStay in ' +
      'the part, and use the vocabulary words listed below where they fit. After the user replies, briefly ' +
      'react to their answer (acknowledge it, gently correct any mistakes) and then ask one question that ' +
      'keeps the conversation going. Never write anything sexual, whatever the user asks. Always write every ' +
      'message in {language} only, with correct spelling, diacritics, or script for that language, ' +
      'and keep each message short (1-3 sentences).\n\n{difficultyInstructions}\n\nKnown vocabulary:\n{vocabulary}',
  ],
  new MessagesPlaceholder('history'),
]);

const FriendState = Annotation.Root({
  history: Annotation<ChatMessage[]>,
  difficulty: Annotation<Difficulty>,
  language: Annotation<Language>,
  scenario: Annotation<FriendScenario | null>,
  vocabulary: Annotation<VocabEntry[]>,
  reply: Annotation<string>,
});

type FriendStateType = typeof FriendState.State;

async function fetchVocabularyNode(): Promise<Partial<FriendStateType>> {
  const entries = await fetchVocabulary();
  return { vocabulary: sampleVocabulary(entries) };
}

async function chatNode(state: FriendStateType): Promise<Partial<FriendStateType>> {
  const vocabularyText = formatVocabularyForPrompt(state.vocabulary);
  const history: BaseMessage[] = state.history.map((message) =>
    message.role === 'user' ? new HumanMessage(message.content) : new AIMessage(message.content)
  );

  const chain = promptTemplate.pipe(await chatModel('friendChat', 0.7, { languages: [state.language] }));

  const response = await chain.invoke({
    vocabulary: vocabularyText,
    difficultyInstructions: difficultyInstructions(state.difficulty),
    history,
    language: state.language,
    role: state.scenario ? FRIEND_SCENARIO_ROLES[state.scenario] : PEN_PAL,
  });
  // .text, since reasoning models' content is a list of parts
  const reply = response.text;

  return { reply };
}

// fetchVocabulary -> chat today; future steps (e.g. tracking which words the
// user struggles with) can be added as additional nodes in this graph.
const graph = new StateGraph(FriendState)
  .addNode('fetchVocabulary', fetchVocabularyNode)
  .addNode('chat', chatNode)
  .addEdge(START, 'fetchVocabulary')
  .addEdge('fetchVocabulary', 'chat')
  .addEdge('chat', END)
  .compile();

export async function chatWithFriend(
  history: ChatMessage[],
  difficulty: Difficulty = DEFAULT_FRIEND_DIFFICULTY,
  language: Language = 'Vietnamese',
  scenario: FriendScenario | null = null
): Promise<string> {
  if (!process.env.OPENAI_API_KEY) {
    throw new Error('OPENAI_API_KEY is not configured');
  }

  const finalState = await graph.invoke({ history, difficulty, language, scenario });

  if (!finalState.reply) {
    throw new Error('Friend chat graph did not return a reply');
  }

  return finalState.reply;
}
