import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { expect, it } from 'vitest';

// Exercise the example's actual predicates, not a second implementation. This
// fixture cannot establish availability or provenance of OS subject attributes.
it('matches only the exact Agent, target and restart; action details cannot supply identity', () => {
  const source = readFileSync('../packaging/restart.rules.example', 'utf8');
  type Fields = Record<string, unknown>;
  let rule!: (action: Fields, subject: Fields) => string;
  runInNewContext(source, { polkit: {
    Result: { YES: 'yes', NO: 'no', NOT_HANDLED: 'skip' },
    addRule: (fn: typeof rule) => { rule = fn; },
  } });
  const agent = { user: 'localplane', system_unit: 'localplane-agent.service', no_new_privileges: true };
  const evaluate = (subject: Fields, unit = 'example-worker.service', verb = 'restart',
    id = 'org.freedesktop.systemd1.manage-units') => {
    const details: Fields = { ...agent, unit, verb };
    return rule({ id, lookup: (key: string) => details[key] }, subject);
  };
  expect(evaluate(agent)).toBe('yes');
  expect(evaluate({ user: 'localplane' })).toBe('no');
  expect(evaluate({ ...agent, system_unit: 'localplane-backend.service' })).toBe('no');
  for (const nnp of [false, undefined, 'true', 1]) {
    expect(evaluate({ ...agent, no_new_privileges: nnp })).toBe('no');
  }
  for (const verb of ['start', 'stop', 'reload', 'try-restart', '']) {
    expect(evaluate(agent, undefined, verb)).toBe('no');
  }
  expect(evaluate(agent, 'example-worker@1.service')).toBe('no');
  expect(evaluate({ ...agent, user: 'other' })).toBe('skip');
  expect(evaluate(agent, undefined, undefined, 'org.freedesktop.systemd1.manage-unit-files')).toBe('skip');
});
