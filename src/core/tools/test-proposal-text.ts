/**
 * For tests of the `propose_*` tools: whether a text tells the model to describe the card's choice as still open. The
 * reply keeps its text after the student decides, so the model is never asked to write that: the card says the choice
 * waits, and then what was chosen. A sentence that forbids it ("never say what they still have to press") is fine.
 */
const OPEN_CHOICE = [
  // "nothing changes until they apply it", "nothing has changed yet"
  /nothing (changes|has changed|exists|is deleted) (until|yet)/gi,
  /until (the student|they) (applies|apply|presses|press|confirms?|creates?)/gi,
  // "say that the student must press Apply", "tell them to click Applica", "they have to confirm"
  /\b(must|has to|have to|needs? to|should)\s+(press|click|tap|apply|confirm|create)\b/gi,
  /\bto\s+(press|click|tap)\b/gi,
  /\b(press|click|tap)(es|s)?\s+(apply|applica|on|the|«|")/gi,
];

/** A word that turns what follows it in the sentence into a prohibition. */
const NEGATION = /\b(never|not|no|nor|don't|do not)\b/i;

export function describesChoiceAsOpen(text: string): boolean {
  for (const sentence of text.split(/(?<=[.!?])\s+/)) {
    for (const pattern of OPEN_CHOICE)
      for (const match of sentence.matchAll(pattern)) if (!NEGATION.test(sentence.slice(0, match.index))) return true;
  }
  return false;
}
