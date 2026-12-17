import { match } from 'ts-pattern'

export interface HoverGate {
  enabled: boolean
  hoveredIndex: number | null
  pointer: { x: number; y: number } | null
}

export enum HoverEventKind {
  Reset = 'reset',
  ResultsChanged = 'results-changed',
  PointerMove = 'pointer-move',
  HoverIn = 'hover-in',
  HoverOut = 'hover-out',
}

export type HoverEvent =
  | { kind: HoverEventKind.Reset }
  | { kind: HoverEventKind.ResultsChanged }
  | { kind: HoverEventKind.PointerMove; x: number; y: number }
  | { kind: HoverEventKind.HoverIn; index: number }
  | { kind: HoverEventKind.HoverOut; index: number }

export interface HoverStep {
  gate: HoverGate
  select: number | null
}

export function initialHoverGate(): HoverGate {
  return { enabled: false, hoveredIndex: null, pointer: null }
}

export interface HoverStepInput {
  gate: HoverGate
  event: HoverEvent
  rowCount: number
}

export function hoverStepOf({ gate, event, rowCount }: HoverStepInput): HoverStep {
  return match(event)
    .with({ kind: HoverEventKind.Reset }, (): HoverStep => ({ gate: { ...gate, enabled: false }, select: null }))
    .with({ kind: HoverEventKind.ResultsChanged }, (): HoverStep => ({ gate: { ...gate, enabled: false, hoveredIndex: null }, select: null }))
    .with({ kind: HoverEventKind.PointerMove }, ({ x, y }): HoverStep => {
      const moved = gate.pointer === null || gate.pointer.x !== x || gate.pointer.y !== y
      const next = { ...gate, pointer: { x, y }, enabled: gate.enabled || moved }
      const hovered = gate.hoveredIndex !== null && gate.hoveredIndex < rowCount ? gate.hoveredIndex : null
      return { gate: next, select: moved && !gate.enabled ? hovered : null }
    })
    .with({ kind: HoverEventKind.HoverIn }, ({ index }): HoverStep => ({ gate: { ...gate, hoveredIndex: index }, select: gate.enabled ? index : null }))
    .with({ kind: HoverEventKind.HoverOut }, ({ index }): HoverStep => ({ gate: { ...gate, hoveredIndex: gate.hoveredIndex === index ? null : gate.hoveredIndex }, select: null }))
    .exhaustive()
}
