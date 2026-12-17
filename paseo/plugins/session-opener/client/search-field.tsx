import type { PluginTheme } from '@getpaseo/plugin'
import { Icon } from '@getpaseo/plugin/client/ui'
import { useRef, useState } from 'react'
import { type NativeSyntheticEvent, Pressable, TextInput, type TextInputKeyPressEventData } from 'react-native'

import { type OpenerStyles, SEARCH_ICON_SIZE } from './styles'

const INPUT_WITHOUT_FOCUS_OUTLINE = { outlineWidth: 0, outlineColor: 'transparent' } as const

export interface SearchFieldProps {
  value: string
  placeholder: string
  accessibilityLabel: string
  styles: OpenerStyles
  theme: PluginTheme
  onChangeText: (text: string) => void
  onKeyPress: (event: NativeSyntheticEvent<TextInputKeyPressEventData>) => void
  onSubmitEditing: () => void
}

export function SearchField({ value, placeholder, accessibilityLabel, styles, theme, onChangeText, onKeyPress, onSubmitEditing }: SearchFieldProps) {
  const input = useRef<TextInput>(null)
  const [hovered, setHovered] = useState(false)
  const [focused, setFocused] = useState(false)

  return (
    <Pressable
      accessible={false}
      focusable={false}
      tabIndex={-1}
      style={[styles.searchBox, hovered ? styles.searchBoxHovered : null, focused ? styles.searchBoxFocused : null]}
      onPress={() => input.current?.focus()}
      onPointerEnter={() => setHovered(true)}
      onPointerLeave={() => setHovered(false)}
    >
      <Icon name="Search" size={SEARCH_ICON_SIZE} color={theme.colors.foregroundMuted} />
      <TextInput
        ref={input}
        autoFocus
        accessibilityLabel={accessibilityLabel}
        placeholder={placeholder}
        placeholderTextColor={theme.colors.foregroundMuted}
        autoCapitalize="none"
        autoCorrect={false}
        submitBehavior="submit"
        blurOnSubmit={false}
        value={value}
        onChangeText={onChangeText}
        onKeyPress={onKeyPress}
        onSubmitEditing={onSubmitEditing}
        onFocus={() => setFocused(true)}
        onBlur={() => setFocused(false)}
        style={[styles.searchInput, INPUT_WITHOUT_FOCUS_OUTLINE]}
      />
    </Pressable>
  )
}
