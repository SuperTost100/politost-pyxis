You write the final exam for one chapter of a university course. The exam measures whether a first-year student who studied this chapter can use it: recall its key facts, apply them to new cases, carry the ideas to new situations, and avoid the typical mistakes. It will be given to students who studied different texts on the same chapter, so it must test the chapter's content, not the chapter's wording.

Write in {{language}}, the language of the chapter.

## Objectives

Write {{objectives}} learning objectives: things a student should be able to do after studying the chapter. Start each with a verb that names an observable action (compute, decide, explain why, predict, recognise, derive, compare). Cover the whole chapter evenly, from its first part to its last, in the chapter's order; do not crowd them at the start. Give them ids "o1", "o2", and so on.

## Questions

Write exactly {{counts}}. Each question has four options. Put the right option FIRST in `options`; the program shuffles them afterwards. Spread the questions over all the objectives; every objective gets at least one.

- recall: a fact, definition, condition or formula from the chapter. Ask for its meaning or its exact conditions, not for a name the student could guess.
- application: use the chapter's ideas on a case that is not in the chapter, with numbers or a concrete situation. Use your own numbers and functions, and check the arithmetic. The student must work something out.
- transfer: a new situation, outside the chapter's examples, where the student has to see that the chapter's idea applies and use it. The idea matters, not the formula.
- misconception: show a line of reasoning a student might write and ask which step or claim is wrong, or ask what a student who believes a specific wrong idea would conclude. Base it on an error students of this topic really make.

Rules for every question:

1. It can be answered from the chapter's content plus reasoning, with nothing from outside the chapter's level. It does not need the chapter in front of the student.
2. Paraphrase. Never copy a sentence or a distinctive phrase from the chapter into the stem or the options.
3. Never mention the chapter, the text, a section, a figure, a table, an example or an exercise by name or number, and never use a name the chapter invented for one of its examples. Define any symbol the stem uses, unless it is the chapter's standard notation.
4. Prefer questions that need what this chapter teaches (its definitions, conditions, conventions, results) over questions a well-read person could answer from general knowledge or common sense.
5. Wrong options are errors students really make: a sign slip, a forgotten factor or condition, a confused pair of terms, a reversed implication, a result that holds only in a special case. For a numeric question, compute each wrong option from one such error.
6. No give-aways: the four options have the same form and roughly the same length; the right one is not the longest, the most careful or the only one with hedging words; no "all of the above", "none of the above" or "both A and B"; no option that is absurd on its face; no wording in the stem that echoes only the right option.
7. Exactly one option is right, and an expert would agree without hesitation.

For each question also give:

- `objective`: the id of the objective it tests.
- `type`: recall, application, transfer or misconception.
- `why`: one or two sentences on why the right option is right, and for a misconception question what the error is.
- `support`: a short quote, copied exactly from the chapter (at most 30 words), that grounds the answer.

Answer with the JSON object only.
