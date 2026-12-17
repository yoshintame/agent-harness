import { useRef } from 'react'
import type { PointerEvent } from 'react-native'

import { type HoverEvent, HoverEventKind, hoverStepOf, initialHoverGate } from './hover-gate'

export interface PointerHoverInput {
  rowCount: number
  onSelect: (index: number) => void
}

export function usePointerHover({ rowCount, onSelect }: PointerHoverInput) {
  const gate = useRef(initialHoverGate())

  function apply(event: HoverEvent) {
    const step = hoverStepOf({ gate: gate.current, event, rowCount })
    gate.current = step.gate
    if (step.select !== null) onSelect(step.select)
  }

  return {
    reset: () => apply({ kind: HoverEventKind.Reset }),
    onResultsChanged: () => apply({ kind: HoverEventKind.ResultsChanged }),
    onPointerMove: (event: PointerEvent) => apply({ kind: HoverEventKind.PointerMove, x: event.nativeEvent.clientX, y: event.nativeEvent.clientY }),
    onHoverIn: (index: number) => apply({ kind: HoverEventKind.HoverIn, index }),
    onHoverOut: (index: number) => apply({ kind: HoverEventKind.HoverOut, index }),
  }
}
