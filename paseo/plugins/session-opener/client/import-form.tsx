import type { PluginTheme } from '@getpaseo/plugin'
import { useRpc } from '@getpaseo/plugin/client'
import { Icon, ProviderIcon } from '@getpaseo/plugin/client/ui'
import { useMutation, useQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Pressable, Text, View } from 'react-native'

import { type ImportResult, importRpc, type PlacementChoice, placementsRpc, type SessionRow } from '../shared/contracts'
import { type ImportOption, importChoiceOf, importDirectoryOf, OptionKind, projectOptionLabelOf } from './import-choice'
import { RESTORE_PREVIOUS_AGENT_NOTE, recoveryTextOf } from './recovery-text'
import { rpcErrorTextOf } from './rpc-error'
import type { OpenerStyles } from './styles'
import { OPENER_QUERY_KEY } from './use-opener-actions'

export interface ImportFormProps {
  target: SessionRow
  theme: PluginTheme
  styles: OpenerStyles
  onClose: () => void
  onImported: (result: ImportResult) => void
}

export function ImportForm({ target, theme, styles, onClose, onImported }: ImportFormProps) {
  const placements = useRpc(placementsRpc)
  const importSession = useRpc(importRpc)
  const found = useQuery({
    queryKey: [OPENER_QUERY_KEY, 'placements', target.provider, target.id],
    queryFn: () => placements({ provider: target.provider, sessionId: target.id }),
  })
  const [option, setOption] = useState<ImportOption | null>(null)
  const [projectId, setProjectId] = useState<string | null>(null)
  const [pickerOpen, setPickerOpen] = useState(false)
  const importing = useMutation({
    mutationFn: (placement: PlacementChoice) => importSession({ provider: target.provider, sessionId: target.id, placement }),
    onSuccess: (result) => onImported(result),
  })

  const data = found.data
  const { option: chosenOption, projectId: chosenProjectId, placement } = data ? importChoiceOf({ placements: data, option, projectId }) : { option: null, projectId: null, placement: null }
  const chosenProject = data?.projects.find(({ id }) => id === chosenProjectId) ?? null
  const blocked = [(data?.problem ?? null) !== null, placement === null, importing.isPending].some(Boolean)
  const importDirectory = data ? importDirectoryOf({ placements: data, placement }) : null
  const recoveryNote = importDirectory === null ? null : recoveryTextOf(importDirectory)

  return (
    <View style={styles.modalSection}>
      <View style={styles.option}>
        <ProviderIcon provider={target.provider} size={18} color={theme.colors.foreground} />
        <View style={styles.optionBody}>
          <Text numberOfLines={2} style={styles.modalText}>
            {target.title ?? 'Untitled session'}
          </Text>
          <Text selectable numberOfLines={1} style={styles.modalMono}>
            {target.id}
          </Text>
          {data ? (
            <Text numberOfLines={2} style={styles.modalMono}>
              {data.session.directories.map(({ path }) => path).join(', ') || 'no working directory recorded'}
            </Text>
          ) : null}
        </View>
      </View>

      {found.isPending ? <Text style={styles.rowDetail}>Looking up workspaces and projects…</Text> : null}
      {found.error ? <Text style={styles.errorText}>{rpcErrorTextOf(found.error)}</Text> : null}
      {data?.problem ? <Text style={styles.errorText}>{data.problem}</Text> : null}

      {data && data.problem === null ? (
        <>
          <Text style={styles.modalLabel}>{data.workspaces.length > 0 ? 'Workspaces on this directory' : 'No visible workspace is open on this directory'}</Text>
          {data.workspaces.map((workspace) => {
            const selected = chosenOption?.kind === OptionKind.Workspace ? chosenOption.workspaceId === workspace.id : false
            return (
              <Pressable
                key={workspace.id}
                accessibilityRole="radio"
                accessibilityState={{ checked: selected }}
                style={[styles.option, selected ? styles.optionSelected : null]}
                onPress={() => setOption({ kind: OptionKind.Workspace, workspaceId: workspace.id })}
              >
                <Icon name={selected ? 'CircleDot' : 'Circle'} size={16} color={selected ? theme.colors.accent : theme.colors.foregroundMuted} />
                <View style={styles.optionBody}>
                  <Text numberOfLines={1} style={styles.modalText}>
                    {workspace.name}
                  </Text>
                  <Text numberOfLines={1} style={styles.rowDetail}>
                    {`${workspace.projectName}  ·  ${workspace.directory}`}
                  </Text>
                </View>
              </Pressable>
            )
          })}

          <Pressable
            accessibilityRole="radio"
            accessibilityState={{ checked: chosenOption?.kind === OptionKind.NewWorkspace }}
            style={[styles.option, chosenOption?.kind === OptionKind.NewWorkspace ? styles.optionSelected : null]}
            onPress={() => setOption({ kind: OptionKind.NewWorkspace })}
          >
            <Icon
              name={chosenOption?.kind === OptionKind.NewWorkspace ? 'CircleDot' : 'Circle'}
              size={16}
              color={chosenOption?.kind === OptionKind.NewWorkspace ? theme.colors.accent : theme.colors.foregroundMuted}
            />
            <View style={styles.optionBody}>
              <Text style={styles.modalText}>New workspace in project</Text>
              <Text numberOfLines={1} style={styles.rowDetail}>
                {chosenProject ? `${chosenProject.name}  ·  ${chosenProject.root}` : 'Choose a project for the new workspace'}
              </Text>
            </View>
            <Pressable
              accessibilityRole="button"
              accessibilityLabel="Choose project"
              style={styles.rowAction}
              onPress={() => {
                setOption({ kind: OptionKind.NewWorkspace })
                setPickerOpen((current) => !current)
              }}
            >
              <View style={styles.rowTitleLine}>
                <Text style={styles.rowActionText}>{chosenProject?.name ?? 'Choose project'}</Text>
                <Icon name={pickerOpen ? 'ChevronUp' : 'ChevronDown'} size={14} color={theme.colors.foreground} />
              </View>
            </Pressable>
          </Pressable>

          {pickerOpen ? (
            <View style={styles.picker}>
              {data.projects.map((project) => (
                <Pressable
                  key={project.id}
                  accessibilityRole="menuitem"
                  style={[styles.pickerItem, project.id === chosenProjectId ? styles.pickerItemSelected : null]}
                  onPress={() => {
                    setProjectId(project.id)
                    setOption({ kind: OptionKind.NewWorkspace })
                    setPickerOpen(false)
                  }}
                >
                  <Icon name={project.id === chosenProjectId ? 'Check' : 'Folder'} size={14} color={theme.colors.foregroundMuted} />
                  <View style={styles.optionBody}>
                    <Text numberOfLines={1} style={styles.modalText}>
                      {projectOptionLabelOf(project)}
                    </Text>
                    <Text numberOfLines={1} style={styles.rowDetail}>
                      {project.root}
                    </Text>
                  </View>
                </Pressable>
              ))}
            </View>
          ) : null}
        </>
      ) : null}

      {data && data.problem === null && importDirectory !== null ? (
        <Text numberOfLines={2} style={styles.rowDetail}>
          {`The session will run in ${importDirectory.path}`}
        </Text>
      ) : null}
      {data && data.problem === null && recoveryNote !== null ? <Text style={styles.warningText}>{recoveryNote}</Text> : null}
      {data && data.problem === null ? <Text style={styles.rowDetail}>{RESTORE_PREVIOUS_AGENT_NOTE}</Text> : null}

      {importing.error ? <Text style={styles.errorText}>{`Import failed: ${rpcErrorTextOf(importing.error)}`}</Text> : null}

      <View style={styles.buttons}>
        <Pressable accessibilityRole="button" style={styles.button} onPress={onClose}>
          <Text style={styles.buttonText}>Cancel</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          disabled={blocked}
          style={[styles.primaryButton, blocked ? styles.primaryButtonDisabled : null]}
          onPress={() => {
            if (placement !== null) importing.mutate(placement)
          }}
        >
          <Text style={styles.primaryButtonText}>{importing.isPending ? 'Importing…' : 'Import and open'}</Text>
        </Pressable>
      </View>
    </View>
  )
}
