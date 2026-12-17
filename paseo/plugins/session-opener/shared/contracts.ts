import { defineRpc, type RpcOutput } from '@getpaseo/plugin'
import { z } from 'zod'

export enum Provider {
  Claude = 'claude',
  Codex = 'codex',
}

export enum RowKind {
  LiveAgent = 'live-agent',
  ArchivedAgent = 'archived-agent',
  Workspace = 'workspace',
  HiddenWorkspace = 'hidden-workspace',
  Session = 'session',
}

export enum MatchKind {
  Id = 'id',
  Name = 'name',
  Details = 'details',
  Recent = 'recent',
}

export enum PlacementChoiceKind {
  Workspace = 'workspace',
  Project = 'project',
}

const rowFields = {
  id: z.string(),
  title: z.string().nullable(),
  updatedAt: z.string().nullable(),
  matchedBy: z.enum(MatchKind),
}

export const openerRowSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal([RowKind.LiveAgent, RowKind.ArchivedAgent]),
    ...rowFields,
    provider: z.string(),
    directory: z.string(),
    projectName: z.string().nullable(),
    workspaceName: z.string().nullable(),
    hidden: z.boolean(),
  }),
  z.object({
    kind: z.literal([RowKind.Workspace, RowKind.HiddenWorkspace]),
    ...rowFields,
    directory: z.string().nullable(),
    projectName: z.string(),
  }),
  z.object({
    kind: z.literal(RowKind.Session),
    ...rowFields,
    provider: z.enum(Provider),
    directory: z.string().nullable(),
  }),
])

export type OpenerRow = z.infer<typeof openerRowSchema>

export type SessionRow = Extract<OpenerRow, { kind: RowKind.Session }>

export const searchRpc = defineRpc({
  name: 'search',
  input: z.object({ query: z.string() }),
  output: z.object({
    rows: z.array(openerRowSchema),
    total: z.number().int(),
    idAndNameMatched: z.boolean(),
    sessionCount: z.number().int(),
  }),
})

const sessionKeySchema = z.object({
  provider: z.enum(Provider),
  sessionId: z.string().min(1),
})

export type SearchResult = RpcOutput<typeof searchRpc>

export const placementsRpc = defineRpc({
  name: 'placements',
  input: sessionKeySchema,
  output: z.object({
    session: z.object({
      provider: z.enum(Provider),
      sessionId: z.string(),
      title: z.string().nullable(),
      directories: z.array(z.string()),
    }),
    workspaces: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        projectName: z.string(),
        directory: z.string(),
      }),
    ),
    projects: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        root: z.string(),
      }),
    ),
    suggestedProjectId: z.string().nullable(),
    problem: z.string().nullable(),
  }),
})

export type Placements = RpcOutput<typeof placementsRpc>

export const placementChoiceSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal(PlacementChoiceKind.Workspace), workspaceId: z.string() }),
  z.object({ kind: z.literal(PlacementChoiceKind.Project), projectId: z.string() }),
])

export type PlacementChoice = z.infer<typeof placementChoiceSchema>

export const importRpc = defineRpc({
  name: 'import',
  input: sessionKeySchema.extend({ placement: placementChoiceSchema }),
  output: z.object({
    agentId: z.string(),
    workspaceId: z.string(),
    createdWorkspace: z.boolean(),
  }),
})

export type ImportResult = RpcOutput<typeof importRpc>

export const unarchiveRpc = defineRpc({
  name: 'unarchive',
  input: z.object({ agentId: z.string().min(1) }),
  output: z.object({ agentId: z.string(), unarchived: z.boolean() }),
})
