// test:context-name — P3 self-naming (Step 5 / Principle 1). Hermetic: the structured-output schema +
// the graceful, concurrency-capped batch namer, with a FakeContextNamer (zero network, zero model cost).
//
//   tsx test/context-name-test.ts

import { ContextNameSchema } from '../src/modules/context/domain/contextName';
import { FakeContextNamer, nameContexts, type NameInput, type Namable } from '../src/modules/context/application/ContextNamer';

let pass = 0, fail = 0;
const ok = (c: boolean, m: string): void => { if (c) { pass++; console.log('  ✓ ' + m); } else { fail++; console.log('  ✗ ' + m); } };

(async () => {
  console.log('\n# the name schema (constrained output)');
  ok(ContextNameSchema.safeParse({ name: 'Acme website rebuild', description: 'The redesign engagement.' }).success, 'a well-formed name validates');
  ok(!ContextNameSchema.safeParse({ name: '', description: 'x' }).success, 'an empty name is rejected (the model must produce a real name)');

  console.log('\n# nameContexts — the batch over the few, graceful');
  const items: Namable[] = [
    { id: 'c1', kind: 'venture', currentLabel: 'acme.com', members: ['Jane Doe', 'John Smith'] },
    { id: 'c2', kind: 'household', currentLabel: 'school domain', members: ['École Jean Moulin', 'Marie'] },
  ];
  const namer = new FakeContextNamer((i: NameInput) => ({ name: `Named:${i.members[0]}`, description: `from ${i.kind}` }));
  const got = await nameContexts(namer, items);
  ok(got.size === 2 && got.get('c1')!.name === 'Named:Jane Doe', 'every context gets a fresh name from its real members');

  const failing = new FakeContextNamer(() => { throw new Error('model down'); });
  const none = await nameContexts(failing, items);
  ok(none.size === 0, 'a failed name is dropped — the deterministic label is kept (honest emptiness)');

  console.log(`\n# results: ${pass} pass, ${fail} fail`);
  process.exit(fail > 0 ? 1 : 0);
})();
