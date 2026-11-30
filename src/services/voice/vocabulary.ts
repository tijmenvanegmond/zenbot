/**
 * Words speech-to-text gets wrong, in two lists that work differently:
 *
 * - Hints go into the transcription prompt ("spell these like this"):
 *   "Zenbot" always, plus SPEECH_HINTS for names and server slang, sparingly.
 *   A hinted word gets "heard" in breaths and clicks (tested: 0.6s of noise
 *   -> "Zenbot"), but noise only ever produces the word on its own - so a
 *   transcript that is nothing but hinted words is dropped (isOnlyHints).
 * - KNOWN_MISHEARINGS fix words after transcription. They only rewrite
 *   what was actually heard, so they can't invent anything.
 */

/** Always hinted: the name that makes Zenbot answer */
export const ZENBOT_HINT = "Zenbot";

/**
 * Server-specific names and words for the transcription prompt, on top of
 * ZENBOT_HINT. Noise that slips past the level gate can come back as a
 * hinted word (tested: a click burst -> "The worst of us"); isOnlyHints
 * drops those, but a hint can still replace a real word mid-sentence. So
 * this is opt-in and the people in voice are NOT added automatically. Add a
 * word when it's misheard often and matters; prefer KNOWN_MISHEARINGS when
 * the mishearing is predictable.
 */
export const SPEECH_HINTS: string[] = [
  // e.g. "Osha", "Murloc", "Zenyatta"
];

// Zenbot's name as transcription mangles it: "Zenbot", "Zen bot", "ZennBot",
// "Xenbot", "Zenyatta", and when it misses entirely "Tim Bolts", "Then Bolt",
// "tim-bolt", "Sim bot" (a z/s/t/th sound, a vowel, n/m, "bolt")
const ZENBOT_SOUNDS =
  "\\b[zx]en+[\\s-]?(?:bot|yatta)?\\b|\\b(?:z|x|s|t|th)[eiy]+[nm]+[\\s-]?b[oa]l?ts?\\b";

/** Zenbot is addressed (any spelling) */
export const WAKE_WORD = new RegExp(ZENBOT_SOUNDS, "i");

/** Word fixes applied to every transcript: [pattern, replacement] */
const KNOWN_MISHEARINGS: [RegExp, string][] = [
  // Only the misheard forms - "zen" on its own stays "zen"
  [
    /\b(?:z|x|s|t|th)[eiy]+[nm]+[\s-]?b[oa]l?ts?\b|\b[zx]en+[\s-]?bot\b/gi,
    "Zenbot",
  ],
];

export const fixKnownMishearings = (text: string): string =>
  KNOWN_MISHEARINGS.reduce(
    (fixed, [pattern, replacement]) => fixed.replace(pattern, replacement),
    text,
  );

/**
 * What transcription makes of some noise besides hinted words: an empty
 * timestamp, "00:00" (2 of 24 noise clips in a stress test; "9:00" for "nine
 * o'clock" is real and stays)
 */
export const isNoiseArtifact = (text: string): boolean =>
  /^[\s0:.,]*0[\s0:.,]*$/.test(text);

const plainWords = (text: string) =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ");

/**
 * The transcript is nothing but hinted words ("Zenbot.", "Zenbot? Zenbot",
 * "The worst of us!"): what a hinted model makes of a breath or click.
 * Someone calling Zenbot by name alone loses out - real speech says more.
 */
export const isOnlyHints = (text: string, hints: string[]): boolean => {
  let rest = ` ${plainWords(text)} `;
  if (!rest.trim()) return false;
  for (const hint of hints.map(plainWords).filter(Boolean)) {
    // Repeat until stable so "zenbot zenbot" goes too (matches share spaces)
    let previous;
    do {
      previous = rest;
      rest = rest.replace(` ${hint} `, " ");
    } while (rest !== previous);
  }
  return rest.trim() === "";
};
