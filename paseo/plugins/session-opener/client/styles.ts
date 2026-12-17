import type { PluginTheme } from '@getpaseo/plugin'
import { StyleSheet } from 'react-native'

export const ROW_HEIGHT = 62
export const SEARCH_ICON_SIZE = 14

export interface OpenerStylesInput {
  theme: PluginTheme
  compact: boolean
}

export function openerStylesOf({ theme, compact }: OpenerStylesInput) {
  const { colors } = theme
  const base = theme.fontSize?.base ?? 14
  const small = theme.fontSize?.sm ?? 12
  const searchHeight = compact ? 44 : 32
  const searchLineHeight = Math.round(base * 1.4)

  return StyleSheet.create({
    screen: { flex: 1, minHeight: 0, backgroundColor: colors.surface0, paddingHorizontal: compact ? 12 : 24, paddingTop: compact ? 12 : 20, gap: 10 },
    searchBox: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: 8,
      minHeight: searchHeight,
      paddingHorizontal: 12,
      paddingVertical: (searchHeight - searchLineHeight - 2) / 2,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: 'transparent',
      backgroundColor: colors.surface2,
      outlineWidth: 0,
      outlineColor: 'transparent',
    },
    searchBoxHovered: { borderColor: colors.border },
    searchBoxFocused: { borderColor: colors.border, outlineColor: colors.accent, outlineOffset: 1, outlineStyle: 'solid', outlineWidth: 2 },
    searchInput: { flex: 1, minWidth: 0, paddingHorizontal: 0, paddingVertical: 0, color: colors.foreground, fontSize: base, lineHeight: searchLineHeight },
    status: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', gap: 8, minHeight: 18 },
    statusText: { color: colors.foregroundMuted, fontSize: small },
    notice: { flexDirection: 'row', alignItems: 'center', gap: 8, padding: 8, borderRadius: 6, backgroundColor: colors.surface1, borderWidth: 1, borderColor: colors.statusWarning },
    noticeText: { flex: 1, color: colors.foreground, fontSize: small },
    errorText: { color: colors.statusDanger, fontSize: small },
    warningText: { color: colors.statusWarning, fontSize: small },
    list: { flex: 1, minHeight: 0 },
    listContent: { paddingBottom: 24 },
    row: {
      height: ROW_HEIGHT,
      flexDirection: 'row',
      alignItems: 'center',
      gap: 12,
      paddingHorizontal: 12,
      borderRadius: 8,
      borderWidth: 1,
      borderColor: 'transparent',
    },
    rowSelected: { backgroundColor: colors.surface2, borderColor: colors.border },
    rowIcon: { width: 28, height: 28, borderRadius: 6, alignItems: 'center', justifyContent: 'center', backgroundColor: colors.surface1 },
    rowBody: { flex: 1, minWidth: 0, gap: 3 },
    rowTitleLine: { flexDirection: 'row', alignItems: 'center', gap: 8, minWidth: 0 },
    rowTitle: { flexShrink: 1, color: colors.foreground, fontSize: base, fontWeight: '500' },
    rowTitleUntitled: { color: colors.foregroundMuted, fontStyle: 'italic' },
    rowDetail: { color: colors.foregroundMuted, fontSize: small },
    badge: { paddingHorizontal: 6, paddingVertical: 1, borderRadius: 4, borderWidth: 1 },
    badgeText: { fontSize: small - 1, fontWeight: '600' },
    rowAction: { paddingHorizontal: 10, paddingVertical: 6, borderRadius: 6, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 },
    rowActionText: { color: colors.foreground, fontSize: small },
    rowHint: { color: colors.foregroundMuted, fontSize: small },
    empty: { paddingVertical: 32, alignItems: 'center', gap: 6 },
    emptyText: { color: colors.foregroundMuted, fontSize: base },
    modalSection: { gap: 8 },
    modalLabel: { color: colors.foregroundMuted, fontSize: small, fontWeight: '600' },
    modalText: { color: colors.foreground, fontSize: base },
    modalMono: { color: colors.foregroundMuted, fontSize: theme.fontSize?.code ?? small },
    option: { flexDirection: 'row', alignItems: 'center', gap: 10, padding: 10, borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 },
    optionSelected: { borderColor: colors.accent, backgroundColor: colors.surface2 },
    optionBody: { flex: 1, minWidth: 0, gap: 2 },
    picker: { borderRadius: 8, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1, overflow: 'hidden' },
    pickerItem: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 10, paddingVertical: 8 },
    pickerItemSelected: { backgroundColor: colors.surface2 },
    buttons: { flexDirection: 'row', justifyContent: 'flex-end', gap: 8 },
    button: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 6, borderWidth: 1, borderColor: colors.border, backgroundColor: colors.surface1 },
    buttonText: { color: colors.foreground, fontSize: base },
    primaryButton: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 6, backgroundColor: colors.accent },
    primaryButtonDisabled: { opacity: 0.5 },
    primaryButtonText: { color: colors.accentForeground, fontSize: base, fontWeight: '600' },
  })
}

export type OpenerStyles = ReturnType<typeof openerStylesOf>
