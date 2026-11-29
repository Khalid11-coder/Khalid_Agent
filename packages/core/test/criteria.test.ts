import { describe, expect, it } from 'vitest';
import { criterionChecks, type TaskAction } from '@khalid-agent/shared';

const check = (id: string, passed: boolean, time: number): TaskAction => ({ id, taskId: 't', sessionId: 's', callId: id, tool: 'verify_command',
  input: { criterion: 'tests' }, risk: 'execute', kind: 'tool', status: passed ? 'succeeded' : 'failed',
  result: { output: '', meta: { verification: { passed } } }, resolution: null, createdAt: time, updatedAt: time + 1 });

describe('criterion checks', () => {
  it('distinguishes missing, successful, failed and stale recorded checks', () => {
    expect(criterionChecks(['tests'], [])[0]?.status).toBe('unverified');
    expect(criterionChecks(['tests'], [check('a', true, 10)])[0]?.status).toBe('passed_command');
    expect(criterionChecks(['tests'], [check('a', false, 10)])[0]?.status).toBe('failed_command');
    const later: TaskAction = { ...check('b', true, 20), tool: 'write_file', risk: 'write', input: {} };
    expect(criterionChecks(['tests'], [check('a', true, 10), later])[0]?.status).toBe('stale');
    const overlap = { ...later, createdAt: 1, updatedAt: 11 };
    expect(criterionChecks(['tests'], [overlap, check('a', true, 10)])[0]?.status).toBe('stale');
  });
});
