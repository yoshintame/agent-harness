import { type PluginSurfaceProps, useRpc } from '@getpaseo/plugin/client'
import { useToast } from '@getpaseo/plugin/client/ui'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { match, P } from 'ts-pattern'

import { type ImportResult, type OpenerRow, RowKind, type SessionRow, unarchiveRpc } from '../shared/contracts'
import { rpcErrorTextOf } from './rpc-error'

export const OPENER_QUERY_KEY = 'session-opener'

export interface OpenerActionsInput {
  navigation: PluginSurfaceProps['navigation']
  onImport: (session: SessionRow) => void
}

export function useOpenerActions({ navigation, onImport }: OpenerActionsInput) {
  const toast = useToast()
  const queryClient = useQueryClient()
  const unarchive = useRpc(unarchiveRpc)
  const unarchiving = useMutation({
    mutationFn: (agentId: string) => unarchive({ agentId }),
    onSuccess: ({ agentId, unarchived }) => {
      void queryClient.invalidateQueries({ queryKey: [OPENER_QUERY_KEY] })
      toast.show(unarchived ? 'Agent unarchived' : 'Agent was not archived', { variant: 'success' })
      openAgent(agentId)
    },
    onError: (error) => toast.error(`Unarchive failed: ${rpcErrorTextOf(error)}`),
  })

  function openAgent(agentId: string) {
    if (!navigation) return toast.error('This Paseo app cannot open agents from a plugin screen')
    navigation.openAgent({ agentId })
  }

  function openWorkspace(workspaceId: string) {
    if (!navigation) return toast.error('This Paseo app cannot open workspaces from a plugin screen')
    navigation.openWorkspace({ workspaceId })
  }

  function activate(row: OpenerRow) {
    match(row)
      .with({ kind: P.union(RowKind.LiveAgent, RowKind.ArchivedAgent) }, ({ id }) => openAgent(id))
      .with({ kind: P.union(RowKind.Workspace, RowKind.HiddenWorkspace) }, ({ id }) => openWorkspace(id))
      .with({ kind: RowKind.Session }, (session) => onImport(session))
      .exhaustive()
  }

  function finishImport({ agentId, createdWorkspace }: ImportResult) {
    void queryClient.invalidateQueries({ queryKey: [OPENER_QUERY_KEY] })
    toast.show(createdWorkspace ? 'Session imported into a new workspace' : 'Session imported', { variant: 'success' })
    openAgent(agentId)
  }

  return {
    activate,
    finishImport,
    unarchive: (row: OpenerRow) => unarchiving.mutate(row.id),
    unarchivingId: unarchiving.isPending ? (unarchiving.variables ?? null) : null,
  }
}
