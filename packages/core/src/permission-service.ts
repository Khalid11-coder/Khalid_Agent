import type { Project } from '@khalid-agent/shared';
import type { Store } from '@khalid-agent/storage';
import { RULE_ACTIONS, parseRule, readProjectRulesFile, type PermissionRules, type RuleAction, type RuleSet } from './permissions.js';

const GLOBAL_KEY = 'permissions';

export type EditableScope = 'global' | 'project';

const clean = (rules: PermissionRules | undefined): PermissionRules => ({
  allow: [...(rules?.allow ?? [])],
  ask: [...(rules?.ask ?? [])],
  deny: [...(rules?.deny ?? [])],
});

/** Stores permission rules: global (all projects) and per project (in the database, not in the repo). */
export class PermissionService {
  constructor(private readonly store: Store) {}

  global(): PermissionRules {
    return clean(this.store.settings.get<PermissionRules>(GLOBAL_KEY));
  }

  project(projectId: string): PermissionRules {
    return clean(this.store.projects.get(projectId)?.settings.permissions as PermissionRules | undefined);
  }

  /** Every rule set that applies in `project`, plus optional session rules. Also returns file errors. */
  sets(project: Project | null, session?: PermissionRules): { sets: RuleSet[]; errors: string[] } {
    const sets: RuleSet[] = [];
    const errors: string[] = [];
    if (session) sets.push({ scope: 'session', rules: session });
    if (project) {
      sets.push({ scope: 'project', rules: this.project(project.id) });
      const file = readProjectRulesFile(project.path);
      if (file.error) errors.push(file.error);
      sets.push({ scope: 'project-file', rules: file.rules });
    }
    sets.push({ scope: 'global', rules: this.global() });
    return { sets, errors };
  }

  add(scope: EditableScope, action: RuleAction, rule: string, projectId?: string): string {
    const normalized = parseRule(rule).raw;
    this.mutate(scope, projectId, (rules) => {
      // A rule lives under one action per scope.
      for (const a of RULE_ACTIONS) rules[a] = (rules[a] ?? []).filter((r) => r !== normalized);
      rules[action]!.push(normalized);
    });
    return normalized;
  }

  /** Removes the rule from every action in the scope. Returns whether anything was removed. */
  remove(scope: EditableScope, rule: string, projectId?: string): boolean {
    let removed = false;
    this.mutate(scope, projectId, (rules) => {
      for (const a of RULE_ACTIONS) {
        const before = rules[a]!.length;
        rules[a] = rules[a]!.filter((r) => r !== rule.trim());
        removed ||= rules[a]!.length !== before;
      }
    });
    return removed;
  }

  private mutate(scope: EditableScope, projectId: string | undefined, fn: (rules: PermissionRules) => void): void {
    if (scope === 'global') {
      const rules = this.global();
      fn(rules);
      this.store.settings.set(GLOBAL_KEY, rules);
      return;
    }
    if (!projectId) throw new Error('A project is required for project rules');
    const project = this.store.projects.get(projectId);
    if (!project) throw new Error(`Project ${projectId} not found`);
    const rules = this.project(projectId);
    fn(rules);
    this.store.projects.update(projectId, { settings: { ...project.settings, permissions: rules } });
  }
}
