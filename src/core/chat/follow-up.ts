import { topicWords } from "../sources/retrieve";

/**
 * Words that, in a message with files, point at the files, say what the student does with them or make the request, and
 * name no topic: "sto studiando questo", "puoi riassumere questi appunti?", "can you summarize this?". A Library passage
 * that shares only such words with the question is not about it.
 */
export const POINTING = new Set([
  // Italian
  "questo", "questa", "questi", "queste", "quello", "quella", "quelli", "quelle", "qui", "qua",
  "sto", "stai", "sta", "stiamo", "studiando", "studio", "studiare", "ripassando", "ripassare", "leggendo", "leggere",
  "aiutami", "aiutarmi", "aiuto", "capire", "capisco", "spiegami", "spiegarmi", "spiegare", "riassumi", "riassumere",
  "riassunto", "dimmi", "parlami", "fammi", "mostrami", "puoi", "potresti", "può", "vorrei", "voglio", "favore", "grazie",
  "file", "allegato", "allegata", "allegati", "allegate", "documento", "foto", "immagine", "immagini", "appunti",
  "slide", "pagina", "pagine", "testo", "testi", "brano", "brani", "paragrafo", "paragrafi",
  // English
  "this", "these", "that", "those", "here", "can", "could", "would", "will", "you", "your", "please", "thanks", "give",
  "show", "want", "need", "help", "understand", "studying", "study", "reading", "read", "going", "through", "over",
  "summarise", "summarize", "summary", "attached", "document", "photo", "picture", "image", "notes", "slides", "page",
  "pages", "text", "texts", "passage", "passages", "paragraph", "paragraphs", "excerpt", "what's", "whats",
]);

/**
 * POINTING and the words that say what the student wants done with what was just discussed, or name a part of it without
 * saying of what: "fammi un esempio numerico breve del teorema", "dammi solo la formula finale", "fammi una mappa", "cosa
 * succede se raddoppia?". A
 * message made only of these names no topic of its own. A word that is mostly a topic stays out ("limite", "serie",
 * "integrale"). Neither mistake is costly: a word missing here has the message searched by its own words, and one too
 * many brings the passages of the question before, while the model reads the message itself either way.
 */
export const REFERRING = new Set([
  ...POINTING,
  // Italian
  "esempio", "esempi", "ancora", "spiega", "spiegalo", "spiegala", "rispiega", "rispiegami", "rispiegamelo", "altro", "altra",
  "altri", "altre", "dettaglio", "dettagli", "dettagliato", "dettagliata", "continua", "prosegui", "procedi", "avanti", "vai",
  "dammi", "dammene", "fanne", "fai", "fare", "farmi", "fammelo", "fammela", "mettila", "mettilo", "mettile", "mettili", "fammene", "scrivi", "scrivimi", "scrivilo",
  "ripeti", "ripetimi", "riscrivi", "riscrivilo", "mostra", "enuncia", "enunciato", "dimostra", "dimostralo", "dimostrazione",
  "risolvi", "risolvilo", "calcola", "calcolalo", "crea", "creami", "prepara", "preparami", "interrogami", "verifica",
  "correggi", "controlla", "parla", "parliamo", "parlare", "passiamo", "torniamo", "vediamo", "solo", "sola", "soltanto",
  "tutto", "tutta", "tutti", "tutte", "breve", "brevi", "brevemente", "corto", "corta", "lungo", "lunga", "sintesi", "sintetico",
  "sintetica", "semplice", "semplici", "semplicemente", "facile", "difficile", "chiaro", "chiara", "meglio", "bene",
  "finale", "finali", "numerico", "numerica", "numerici", "concreto", "concreta", "pratico", "pratica", "riga", "righe",
  "frase", "frasi", "parola", "parole", "punto", "punti", "passo", "passi", "passaggio", "passaggi", "parte", "parti",
  "formula", "formule", "teorema", "teoremi", "legge", "regola", "ipotesi", "tesi", "risultato", "soluzione", "esercizio",
  "esercizi", "problema", "domanda", "domande", "quiz", "mappa", "flashcard", "schema", "tabella", "grafico", "disegno",
  "argomento", "argomenti", "tema", "concetto", "concetti", "capitolo", "capitoli", "libro", "dispensa", "materia", "prima",
  "dopo", "poi", "ora", "adesso", "invece", "anche", "perché", "quando", "dove", "quale", "quali", "qual", "quanto", "sia",
  "succede", "succederebbe", "cambia", "cambiano", "cambierebbe", "raddoppio", "raddoppia", "raddoppiamo", "dimezzo", "dimezza",
  "aumento", "aumenta", "aumentano", "diminuisce", "diminuiscono",
  "sono", "era", "hai", "detto", "capito", "certo", "esatto", "perfetto", "okay", "più", "meno", "molto", "dell", "nell", "sull",
  "dall", "della", "delle", "degli", "dello", "nel", "nella", "nelle", "dal", "dalla", "alla", "alle", "agli", "mia", "mio",
  "miei", "mie", "circa", "modo", "modi", "maniera", "maniere", "elenco", "lista", "principale", "principali", "importante",
  "importanti", "essenziale", "essenziali", "riassumilo", "riassumila", "riassumili", "riassumile", "riassumimi", "riassumermi", "spiegamelo", "spiegamela",
  "due", "tre", "quattro", "cinque", "sei", "sette", "otto", "nove", "dieci", "quindici", "venti",
  // English
  "example", "examples", "another", "detail", "details", "detailed", "continue", "more", "less", "again", "short", "shorter",
  "brief", "briefly", "simple", "simpler", "simply", "only", "just", "final", "numeric", "numerical", "line", "lines",
  "sentence", "word", "words", "step", "steps", "part", "formula", "theorem", "law", "rule", "proof", "prove", "statement",
  "result", "solution", "solve", "exercise", "problem", "question", "questions", "map", "flashcards", "topic", "chapter",
  "chapters", "book", "make", "write", "create", "let", "talk", "now", "then", "why", "when", "where", "which", "who", "are",
  "happens", "changes", "double", "doubles", "halve", "halves", "increase", "increases", "decrease", "decreases",
  "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "fifteen", "twenty", "list", "way", "main", "important",
  "was", "for", "from", "with", "all", "one", "yes", "sure", "same", "previous", "last",
]);

/** Whether a message names no topic of its own, so what it is about is in the conversation before it. */
export function refersBack(text: string): boolean {
  return topicWords(text, REFERRING).length === 0;
}
