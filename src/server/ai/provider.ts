import "server-only";

/**
 * The company that the chat and embedding adapters in this folder send data to, and what its owner has to be told about
 * it. Change it together with them. A new `id` asks every owner for consent again. A new model of the same company does not.
 */
export const AI_PROVIDER = {
  id: "google",
  name: "Google (Gemini API)",
  terms: "On the free tier of the Gemini API, Google may use what it receives to improve its products, and people may read it. " +
    "Google asks not to send personal or confidential data there.",
};
export type AiProvider = typeof AI_PROVIDER;

/** Whether the owner of a connected app agreed to the provider that is used now. Agreeing to another one does not count. */
export const hasConsent = (project: { ai_allowed: boolean; ai_consent_provider: string | null }) =>
  project.ai_allowed && project.ai_consent_provider === AI_PROVIDER.id;

/** For the API, wherever a connected app needs the AI and may not use it. */
export const AI_OFF = "AI use is off for this project. You can turn it on under Integrations.";
