import type { PluginTheme } from '@getpaseo/plugin'
import { useRpc } from '@getpaseo/plugin/client'
import { Icon, Modal } from '@getpaseo/plugin/client/ui'
import { useQuery } from '@tanstack/react-query'
import { Pressable, Text, View } from 'react-native'

import { type OpenerRow, unarchivePlanRpc } from '../shared/contracts'
import { recoveryTextOf } from './recovery-text'
import { rpcErrorTextOf } from './rpc-error'
import type { OpenerStyles } from './styles'
import { OPENER_QUERY_KEY } from './use-opener-actions'

export interface UnarchiveModalProps {
  target: OpenerRow | null
  theme: PluginTheme
  styles: OpenerStyles
  onClose: () => void
  onConfirm: (agentId: string) => void
}

export function UnarchiveModal({ target, theme, styles, onClose, onConfirm }: UnarchiveModalProps) {
  return (
    <Modal
      title="Unarchive agent"
      icon={<Icon name="ArchiveRestore" size={18} color={theme.colors.foreground} />}
      open={target !== null}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <Modal.Content>{target === null ? null : <UnarchivePlanView key={target.id} target={target} styles={styles} onClose={onClose} onConfirm={onConfirm} />}</Modal.Content>
    </Modal>
  )
}

interface UnarchivePlanViewProps {
  target: OpenerRow
  styles: OpenerStyles
  onClose: () => void
  onConfirm: (agentId: string) => void
}

function UnarchivePlanView({ target, styles, onClose, onConfirm }: UnarchivePlanViewProps) {
  const unarchivePlan = useRpc(unarchivePlanRpc)
  const plan = useQuery({ queryKey: [OPENER_QUERY_KEY, 'unarchive-plan', target.id], queryFn: () => unarchivePlan({ agentId: target.id }) })
  const recoveryNote = plan.data ? recoveryTextOf({ path: plan.data.directory, recovery: plan.data.recovery }) : null

  return (
    <View style={styles.modalSection}>
      <Text numberOfLines={2} style={styles.modalText}>
        {target.title ?? target.id}
      </Text>
      {plan.isPending ? <Text style={styles.rowDetail}>Checking the agent's directory…</Text> : null}
      {plan.error ? <Text style={styles.errorText}>{rpcErrorTextOf(plan.error)}</Text> : null}
      {plan.data?.workspaceArchived ? <Text style={styles.rowDetail}>Its workspace is archived and is restored first.</Text> : null}
      {recoveryNote === null ? null : <Text style={styles.warningText}>{recoveryNote}</Text>}

      <View style={styles.buttons}>
        <Pressable accessibilityRole="button" style={styles.button} onPress={onClose}>
          <Text style={styles.buttonText}>Cancel</Text>
        </Pressable>
        <Pressable
          accessibilityRole="button"
          disabled={!plan.data}
          style={[styles.primaryButton, plan.data ? null : styles.primaryButtonDisabled]}
          onPress={() => {
            onClose()
            onConfirm(target.id)
          }}
        >
          <Text style={styles.primaryButtonText}>Unarchive and open</Text>
        </Pressable>
      </View>
    </View>
  )
}
