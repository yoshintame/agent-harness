import type { PluginTheme } from '@getpaseo/plugin'
import { Icon, Modal } from '@getpaseo/plugin/client/ui'

import type { ImportResult, SessionRow } from '../shared/contracts'
import { ImportForm } from './import-form'
import type { OpenerStyles } from './styles'

export interface ImportModalProps {
  target: SessionRow | null
  theme: PluginTheme
  styles: OpenerStyles
  onClose: () => void
  onImported: (result: ImportResult) => void
}

export function ImportModal({ target, theme, styles, onClose, onImported }: ImportModalProps) {
  return (
    <Modal
      title="Import session into Paseo"
      icon={<Icon name="Import" size={18} color={theme.colors.foreground} />}
      open={target !== null}
      onOpenChange={(open) => {
        if (!open) onClose()
      }}
    >
      <Modal.Content>
        {target === null ? null : (
          <ImportForm key={`${target.provider}:${target.id}`} target={target} theme={theme} styles={styles} onClose={onClose} onImported={onImported} />
        )}
      </Modal.Content>
    </Modal>
  )
}
