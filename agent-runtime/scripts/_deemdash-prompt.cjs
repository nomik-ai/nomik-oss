#!/usr/bin/env node
// One-shot, REVIEWED transform: remove the AI-tell em-dash from the RENDERED agent prompt so the model
// stops imitating it (persona-only enforcement, operator decision 2026-06-14). Em-dashes never appear in
// TS syntax, only in comments + string literals, so a whole-file transform only rewrites prose. We KEEP:
//   - tight en-dash ranges ("1–3", "Q1–Q4")            — numeric/compound, not a clause connector
//   - a lone em-dash inside parens "(—)"                — it is the literal SUBJECT of the no-em-dash rule
// Substitution: a "- LABEL — explanation" bullet → colon (reads clean); every other em-dash → comma
// (the blessed, grammar-safe substitution from shared/messageStyle.ts). Run, then `git diff` to review.
const fs = require('node:fs');
const path = require('node:path');

const FILES = [
  'agent-worker/src/persona.ts',
  'agent-worker/src/personaFlavor.ts',
  'agent-worker/src/engines/oraclePrep.ts',
];

function transform(src) {
  let n = 0;
  const count = (re, fn) => { src = src.replace(re, (...a) => { n++; return fn(...a); }); };
  // 1) "- LABEL — rest" (a bullet whose lead is a short Capitalized label) → "- LABEL: rest".
  count(/(\n[ \t]*-[ \t]+[A-Z][A-Za-z0-9 ,/&'()._+-]{0,48}?)[ \t]+[—―][ \t]+/g, (_m, lead) => `${lead}: `);
  // 2) An em-dash / horizontal bar that OPENS a line (stray opener) → drop it.
  count(/(\n)[ \t]*[—―][ \t]+/g, (_m, nl) => nl);
  // 3) Every remaining em-dash / horizontal bar → comma, EXCEPT a lone "(—)" (the rule's own referent).
  count(/(?<!\()[ \t]*[—―][ \t]*(?!\))/g, () => ', ');
  // 4) A SPACED en-dash used as a clause connector → comma (tight en-dash ranges are left alone).
  count(/ +– +/g, () => ', ');
  // 5) Tidy: a comma we created adjacent to an existing one, and a trailing space before a newline.
  src = src.replace(/,[ \t]*,/g, ',').replace(/,[ \t]+\n/g, ',\n');
  return { src, n };
}

let total = 0;
for (const rel of FILES) {
  const abs = path.join(__dirname, '..', rel);
  const before = fs.readFileSync(abs, 'utf8');
  const { src: after, n } = transform(before);
  fs.writeFileSync(abs, after);
  total += n;
  console.log(`${rel}: ${n} replacements`);
}
console.log(`TOTAL: ${total}`);
