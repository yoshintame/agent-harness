import { describe, expect, test } from 'bun:test'

import { type HoverEvent, HoverEventKind, type HoverGate, hoverStepOf, initialHoverGate } from '../client/hover-gate'

function run(events: HoverEvent[], gate: HoverGate = initialHoverGate(), rowCount = 20) {
  const selections: (number | null)[] = []
  let current = gate
  for (const event of events) {
    const step = hoverStepOf({ gate: current, event, rowCount })
    current = step.gate
    selections.push(step.select)
  }

  return { gate: current, selections }
}

const moveTo = (x: number, y: number): HoverEvent => ({ kind: HoverEventKind.PointerMove, x, y })
const hoverIn = (index: number): HoverEvent => ({ kind: HoverEventKind.HoverIn, index })
const hoverOut = (index: number): HoverEvent => ({ kind: HoverEventKind.HoverOut, index })
const reset: HoverEvent = { kind: HoverEventKind.Reset }
const newResults: HoverEvent = { kind: HoverEventKind.ResultsChanged }

describe('hoverStepOf', () => {
  test('a row that comes under a still cursor after the screen opens is not selected', () => {
    expect(run([hoverIn(3)]).selections).toEqual([null])
  })

  test('real pointer motion selects the row already under the cursor, and later hovers select their rows', () => {
    expect(run([hoverIn(3), moveTo(10, 200), hoverOut(3), hoverIn(4), moveTo(10, 260)]).selections).toEqual([null, 3, null, 4, null])
  })

  test('after an arrow key, a query edit or new results, rows sliding under a still cursor are not selected', () => {
    expect(run([moveTo(10, 200), hoverIn(3), reset, hoverOut(3), hoverIn(4)]).selections).toEqual([null, 3, null, null, null])
  })

  test('a pointer event at the last known position after a reset is not motion', () => {
    expect(run([moveTo(10, 200), hoverIn(3), reset, hoverIn(4), moveTo(10, 200), hoverIn(5)]).selections).toEqual([null, 3, null, null, null, null])
  })

  test('moving the pointer along either axis after a reset selects the row under it again', () => {
    expect([
      run([moveTo(10, 200), hoverIn(3), reset, hoverOut(3), hoverIn(4), moveTo(11, 200)]).selections,
      run([moveTo(10, 200), hoverIn(3), reset, hoverOut(3), hoverIn(4), moveTo(10, 201)]).selections,
    ]).toEqual([
      [null, 3, null, null, null, 4],
      [null, 3, null, null, null, 4],
    ])
  })

  test('motion with no row under the cursor selects nothing', () => {
    expect(run([hoverIn(3), hoverOut(3), moveTo(10, 900)]).selections).toEqual([null, null, null])
  })

  test('new results forget the row hovered before them, since its row unmounts without a hover-out', () => {
    expect(run([hoverIn(8), newResults, moveTo(10, 900)]).selections).toEqual([null, null, null])
  })

  test('motion over an index past the end of the current rows selects nothing', () => {
    expect(run([hoverIn(8), moveTo(10, 900)], initialHoverGate(), 3).selections).toEqual([null, null])
  })

  test('leaving a row that is no longer the hovered one keeps the newer hover', () => {
    expect(run([hoverIn(3), hoverIn(4), hoverOut(3), moveTo(10, 260)]).selections).toEqual([null, null, null, 4])
  })
})
