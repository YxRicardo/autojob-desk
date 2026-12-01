import { detectAll } from "tinyld/light";
import { ENGLISH, hasNonEnglishText } from "../ui/public/language.js";

export function requiresEnglish(value, language) {
  return language === ENGLISH && hasNonEnglishText(value, detectAll);
}
