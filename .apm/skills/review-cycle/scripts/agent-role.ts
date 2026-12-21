export enum AgentRole {
  Reviewer = 'reviewer',
  Executor = 'executor',
}

interface RoleTexts {
  action: string
  timeUp: string
  lockDirectory: string
}

const ROLE_TEXTS = {
  [AgentRole.Reviewer]: {
    action: 'review',
    timeUp: 'review time ran out before a reviewer started',
    lockDirectory: 'review slot directory',
  },
  [AgentRole.Executor]: {
    action: 'executor start',
    timeUp: 'executor start ran out of time before the agent started',
    lockDirectory: 'workspace lock directory',
  },
} as const satisfies Record<AgentRole, RoleTexts>

export function textsOf(role: AgentRole): RoleTexts {
  return ROLE_TEXTS[role]
}
