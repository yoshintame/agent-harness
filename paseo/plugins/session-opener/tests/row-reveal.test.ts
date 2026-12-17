import { describe, expect, test } from 'bun:test'

import { revealScrollOffsetOf } from '../client/row-reveal'

const rowHeight = 60
const viewportHeight = 300

describe('revealScrollOffsetOf', () => {
  test('a row fully inside the viewport needs no scroll, including rows touching its top and bottom edges', () => {
    expect([
      revealScrollOffsetOf({ index: 3, rowHeight, scrollOffset: 120, viewportHeight }),
      revealScrollOffsetOf({ index: 2, rowHeight, scrollOffset: 120, viewportHeight }),
      revealScrollOffsetOf({ index: 6, rowHeight, scrollOffset: 120, viewportHeight }),
    ]).toEqual([null, null, null])
  })

  test('a row below the viewport is brought up just to its bottom edge', () => {
    expect(revealScrollOffsetOf({ index: 7, rowHeight, scrollOffset: 120, viewportHeight })).toBe(180)
  })

  test('a row partly cut off at the bottom edge is brought fully into view at the bottom', () => {
    expect(revealScrollOffsetOf({ index: 6, rowHeight, scrollOffset: 100, viewportHeight })).toBe(120)
  })

  test('a row above the viewport is brought down just to its top edge', () => {
    expect(revealScrollOffsetOf({ index: 1, rowHeight, scrollOffset: 120, viewportHeight })).toBe(60)
  })

  test('a row partly cut off at the top edge is brought fully into view at the top', () => {
    expect(revealScrollOffsetOf({ index: 2, rowHeight, scrollOffset: 150, viewportHeight })).toBe(120)
  })

  test('a row far away is placed at the nearer edge instead of the centre', () => {
    expect([
      revealScrollOffsetOf({ index: 40, rowHeight, scrollOffset: 0, viewportHeight }),
      revealScrollOffsetOf({ index: 0, rowHeight, scrollOffset: 2400, viewportHeight }),
    ]).toEqual([2160, 0])
  })

  test('a viewport that is not measured yet never scrolls', () => {
    expect(revealScrollOffsetOf({ index: 40, rowHeight, scrollOffset: 0, viewportHeight: 0 })).toBeNull()
  })
})
