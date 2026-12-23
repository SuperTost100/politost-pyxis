# Copy

Every word on screen is part of the design. Pyxis talks like a calm tutor who sits beside you: plain words, sentence case, the specific thing.

| Rule                                       | Non così                            | Così                                                                       |
| ------------------------------------------ | ----------------------------------- | -------------------------------------------------------------------------- |
| Say plainly what is happening              | Elaborazione in corso…              | Sto leggendo le slide del corso                                            |
| A button names its action                  | OK                                  | Crea l'esame                                                               |
| The way back names its place               | ← Indietro                          | ← Analisi Matematica 2                                                     |
| Headings say what is there                 | Impostazioni generali               | Come ti spiega                                                             |
| No filler badges                           | Lezione «Moto nel piano» NUOVO · AI | Lezione «Moto nel piano»                                                   |
| No labels the layout already gives         | Stato: completato                   | Finita alle 10:42                                                          |
| Sentence case                              | Nuova Flashcard                     | Nuova flashcard                                                            |
| An error says what happened and the fix    | Errore 429                          | Gemini ha finito le richieste per oggi. Falle con Claude o aspetta domani. |
| The names people know                      | Codex, schede                       | ChatGPT, flashcard                                                         |
| No dashes as punctuation; «» around titles | Lezione - Moto nel piano            | Lezione «Moto nel piano»                                                   |
| Italian numbers                            | 12/37 · 2.4GB                       | 12 di 37 · 2,4 GB                                                          |

No emoji in the interface.

## Leaving and deleting

- A confirmation's title is a question in the infinitive: "Eliminare «Fisica 1»?", "Scollegare «Analisi 2»?". A name the student gave (an exam, a subject, a map, a chat, a folder, an activity, a file) is always in «…» in Italian and “…” in English, in every confirmation title and in the sentences that say what happened to it ("Materia «Fisica 2» eliminata."). Its button repeats the action and names the thing: "Elimina l'esame", not "OK" or "Elimina per sempre".
- In a menu, a destructive item is "Elimina" plus the thing, with "…" when a confirmation follows: "Elimina la chat…", and the confirmation's button repeats it without the dots. When nothing is deleted because the thing stays elsewhere, the action keeps its own verb: "Scollega…", "Rimuovi dall'esame". In English: "Delete the chat…" and "Delete the chat".
- The body says what is lost and what stays: "Le fonti della tua Libreria restano." A confirmation that only informs has one button, "Ho capito", and the X.
- Leaving with work that would be lost is always asked in the same words: "Uscire senza salvare?", one sentence on what would be lost ("Il disegno dopo l'ultimo salvataggio andrà perso."), "Resta qui" and "Esci senza salvare". In English: "Leave without saving?", "Stay here" and "Leave without saving".
- A button that discards changes without leaving keeps its own words, such as "Annulla le modifiche" on a save bar.

## The AI tools

A student knows the account, not the program: the tools are Claude, ChatGPT and Gemini in every screen and in both languages (`TOOL_NAMES` in `src/shared/tool-names.ts`), and the thing they are is a _strumento AI_ (an _AI tool_), the word of the Settings page. The program behind a tool (Claude Code, Codex, Antigravity, `TOOL_PROGRAMS`) is written once, as the detail under the tool's name in the Settings list, where the student installs it or signs in to it. Provider ids, settings keys and stored values keep their code names. A control that leads to that Settings page is named for it, "Strumenti AI" ("AI tools"), wherever it sits.

## Italian and English, in step

- Write the Italian first. The English says the same thing in natural English, not word for word.
- Both locale files (`src/renderer/src/locales/it.json` and `en.json`) change in the same pull request. A key that exists in only one language fails review.
- Italian runs about 20% longer, so every screen is checked in Italian at 960px and at 640px, the smallest window.
- _Tu_ in Italian and _you_ in English, never the formal _Lei_.
