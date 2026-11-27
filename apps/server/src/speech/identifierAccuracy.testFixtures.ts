/** A project dictionary of identifiers, as a user would type it in Settings. */
export const ACCURACY_PROJECT_WORDS = [
  "useState",
  "useVoiceConversation",
  "projectTerms",
  "CloudSpeech",
  "makeSpeechTextCorrector",
  "resolveSpeechVocabulary",
  "FrontModelRuntime",
  "stateBlock",
  "Phonon",
  "Parakeet",
].map((term) => ({ term, aliases: [] }));

export const ACCURACY_PERSONAL_WORDS = [
  { term: "GitHub", aliases: [] },
  { term: "Bob", aliases: ["Robert"] },
];

/** What a recognizer heard for a spoken identifier, and the identifier the user meant. */
export const MISHEARD_IDENTIFIERS: ReadonlyArray<{
  readonly heard: string;
  readonly meant: string;
}> = [
  { heard: "rename use state everywhere", meant: "useState" },
  { heard: "open use voice conversation", meant: "useVoiceConversation" },
  { heard: "fix the cloud speach error", meant: "CloudSpeech" },
  { heard: "check make speech text corrector", meant: "makeSpeechTextCorrector" },
  { heard: "update resolve speech vocabulary", meant: "resolveSpeechVocabulary" },
  { heard: "the front model run time crashed", meant: "FrontModelRuntime" },
  { heard: "read the state block again", meant: "stateBlock" },
  { heard: "is phonon loaded", meant: "Phonon" },
  { heard: "download parakeet first", meant: "Parakeet" },
  { heard: "look at projekt terms", meant: "projectTerms" },
  { heard: "push it to git hub", meant: "GitHub" },
  // Near misses made only of ordinary words: the corrector leaves these to the front model.
  { heard: "the use stayed hook breaks", meant: "useState" },
  { heard: "the use voice conversion hook", meant: "useVoiceConversation" },
];

/** Ordinary English, much of it a near miss of a dictionary term; none of it may change. */
export const ORDINARY_SENTENCES: ReadonlyArray<string> = [
  "We use stale information to make predictions.",
  "Use states sparingly in this function.",
  "He used state funding for the project.",
  "They use status codes in every response.",
  "The cloud's speech was clear today.",
  "Clouds speak in the poem.",
  "The project's terms were fair.",
  "Projects term the work differently.",
  "The front models run times are long.",
  "We made speech text corrections yesterday.",
  "Make speech tests correct before lunch.",
  "Resolve the speech vocabulary questions first.",
  "The state blocks the new road.",
  "A stale block of cheese sat there.",
  "The phone on the desk rang twice.",
  "She left her phone on silent.",
  "The parade passed the market.",
  "A paragraph kept going.",
  "Get help from the hub.",
  "The gift hub opened downtown.",
  "Robin brought bread.",
  "Bobby went to the park.",
  "Use your voice in the conversation.",
  "The voice conversation felt warm.",
  "Our conversation used voice notes.",
  "The front door was open all morning.",
  "Run time again and check the clock.",
  "Speak clearly and slowly please.",
  "This is a perfectly normal sentence.",
  "Please send me the report by Friday.",
  "The meeting moved to next week.",
  "We should review the plan together.",
  "Clear skies are expected tomorrow.",
  "The text was correct the first time.",
];
