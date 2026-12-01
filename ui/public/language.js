export const ENGLISH = "en-US";
export const CHINESE = "zh-CN";
export const ENGLISH_FALLBACK = "This text is unavailable in English.";

export function normalizeLocale(locale, fallback = CHINESE) {
  return locale === ENGLISH || locale === CHINESE ? locale : fallback;
}

export function withAgentLanguage(prompt, language) {
  const instruction = language === ENGLISH
    ? "AutoJob display language: English (en-US). Use English for all replies, progress updates, questions, explanations, reasons, summaries, and other text you write for the user or the AutoJob interface, even when the input or a source is in another language. Keep verbatim source evidence, factual names, and fields submitted to employers in their required original form. Translate or summarize sources in English when explaining a decision to the user."
    : "AutoJob display language: Simplified Chinese (zh-CN). Use Simplified Chinese for replies, progress updates, questions, and explanations written for the user. Keep source evidence and employer form fields in their required language.";
  return prompt ? `${instruction}\n\n${prompt}` : instruction;
}

const NON_LATIN_LETTERS = /(?:(?!\p{Script_Extensions=Latin})\p{L})|[\u3000-\u303f\uff01-\uff60]/u;

export function hasNonEnglishText(text, detectAll) {
  if (typeof text !== "string" || !text.trim()) return false;
  if (NON_LATIN_LETTERS.test(text)) return true;
  if (!detectAll) return false;
  for (const sentence of text.split(/\n|(?<=[.!?])\s+/)) {
    const prose = sentence.replace(/https?:\/\/\S+|`[^`]*`|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+/g, "");
    const words = prose.match(/\p{L}+(?:['’]\p{L}+)?/gu) ?? [];
    if (words.length < 2 || /[=<>\\{}]/.test(prose)) continue;
    const wordsAndSpaces = prose.replace(/[^\p{L}\p{M}\p{N}'’\s]+/gu, " ");
    const results = detectAll(wordsAndSpaces);
    const first = results[0];
    const english = results.find(result => result.lang === "en")?.accuracy ?? 0;
    const min = words.length < 4 ? 0.65 : 0.12;
    if (first && first.lang !== "en" && first.accuracy >= min && first.accuracy > english * 2) return true;
  }
  return false;
}

// Keep terminal control sequences intact when passing ordinary English text through.
const ANSI = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[ -/]*[@-Z\\-_])/g;
export function englishTerminal(data, detectAll, localizeNotice) {
  return data.split(/(\r\n|\r|\n)/).map(line => {
    const plain = line.replace(ANSI, "");
    const label = plain.match(/^\[(.*)\]$/)?.[1];
    if (label && localizeNotice) {
      const localized = localizeNotice(label);
      if (localized !== label) return line.includes(label) ? line.replace(label, () => localized) : `[${localized}]`;
    }
    const decoded = plain.replace(/\\u([0-9a-f]{4})/gi, (_, hex) => String.fromCharCode(parseInt(hex, 16)));
    return hasNonEnglishText(decoded, detectAll) ? "\x1b[0m[Non-English output hidden]\x1b[0m" : line;
  }).join("");
}
