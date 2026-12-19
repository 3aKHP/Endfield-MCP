/**
 * Language codes exposed by consumer queries (a consumer capability set; the
 * package contract does not hardcode this list, and installation validates
 * every locale declared in the snapshot's coverage file). Individual keys may
 * still lack a translation in some languages.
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
