/** FR-13: listening in British English through speechSynthesis; the button is hidden where it is missing (A-06). Shared by every view that reads English aloud. */

interface SpeechWindow {
  speechSynthesis?: { cancel(): void; speak(u: unknown): void };
  SpeechSynthesisUtterance?: new (text: string) => { lang: string; rate: number };
}

/** Whether this browser can speak. O(1). */
export function canSpeak(win: SpeechWindow): boolean {
  return Boolean(win.speechSynthesis && win.SpeechSynthesisUtterance);
}

/** Reads `text` aloud in British English, as the prototype did. False when unavailable. */
export function speak(win: SpeechWindow, text: string): boolean {
  const synth = win.speechSynthesis;
  const Utterance = win.SpeechSynthesisUtterance;
  if (!synth || !Utterance) return false;
  synth.cancel();
  const u = new Utterance(text);
  u.lang = 'en-GB';
  u.rate = 0.92;
  synth.speak(u);
  return true;
}
