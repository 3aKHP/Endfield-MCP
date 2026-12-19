/**
 * Languages the text snapshot carries. A snapshot that passes installation
 * has text in every one of them (contract §9); individual keys may still
 * lack a translation in some languages.
 */

export const LANGUAGES = [
  "CN",
  "TC",
  "EN",
  "JP",
  "KR",
  "RU",
  "MX",
  "BR",
  "DE",
  "FR",
  "VN",
  "TH",
  "ID",
  "IT",
] as const;

export type Language = (typeof LANGUAGES)[number];

export const DEFAULT_LANGUAGE: Language = "CN";

export function isLanguage(value: string): value is Language {
  return (LANGUAGES as readonly string[]).includes(value);
}
