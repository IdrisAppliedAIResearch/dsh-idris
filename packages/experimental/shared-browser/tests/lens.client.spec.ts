/** Where the picture lies, and which pixel of the page is under a finger. */
import { describe, expect, it } from 'vitest'
import { PLAIN, clamp, pan, reveal, scaleOf, toPage, toPlace, zoomTo, type Place } from '../src/client/model/lens.ts'

const page = { width: 393, height: 600 }
const place: Place = { ...page, covered: 0 }

describe('fitting', () => {
  it('shows a page of the same size as it is', () => {
    expect(scaleOf(place, page, 1)).toBe(1)
    expect(toPage({ x: 40, y: 50 }, PLAIN, place, page)).toEqual({ x: 40, y: 50 })
  })

  it('makes a large page smaller, and puts a small one in the middle', () => {
    const [large, small] = [{ width: 786, height: 900 }, { width: 200, height: 400 }]
    expect(scaleOf(place, large, 1)).toBe(0.5)
    expect(toPage({ x: 393, y: 100 }, PLAIN, place, large)).toEqual({ x: 785, y: 200 })
    expect(toPlace({ x: 0, y: 0, ...small }, PLAIN, place, small).x).toBe(96.5)
    expect(toPage({ x: 96.5, y: 10 }, PLAIN, place, small)).toEqual({ x: 0, y: 10 })
  })
})

describe('zooming', () => {
  it('keeps the point under the fingers', () => {
    const at = { x: 200, y: 300 }
    const before = toPage(at, PLAIN, place, page)
    const lens = zoomTo(PLAIN, 2.5, at, place, page)
    const after = toPage(at, lens, place, page)
    expect(after.x).toBeCloseTo(before.x)
    expect(after.y).toBeCloseTo(before.y)
  })

  it('stays between the whole page and five times as large, and inside the page', () => {
    expect(zoomTo(PLAIN, 0.2, { x: 0, y: 0 }, place, page)).toEqual(PLAIN)
    expect(zoomTo(PLAIN, 50, { x: 0, y: 0 }, place, page).zoom).toBe(5)
    expect(clamp({ zoom: 2, x: -50, y: 9999 }, place, page)).toEqual({ zoom: 2, x: 0, y: 300 })
  })
})

describe('moving', () => {
  it('leaves everything to the page while the picture is whole', () => {
    expect(pan(PLAIN, { x: 0, y: 40 }, place, page)).toEqual({ lens: PLAIN, rest: { x: 0, y: 40 } })
  })

  it('moves a zoomed picture first and scrolls the page at its edge', () => {
    const { lens, rest } = pan({ zoom: 2, x: 0, y: 290 }, { x: 0, y: 40 }, place, page)
    expect(lens.y).toBe(300)
    expect(rest.y).toBe(10)
  })
})

describe('the keyboard', () => {
  const covered: Place = { ...place, covered: 340 }

  it('lifts a field that it would hide, and only as far as needed', () => {
    const lens = reveal(PLAIN, { x: 20, y: 500, width: 350, height: 40 }, covered, page)
    expect(lens.y).toBe(500 + 40 + 24 - 260)
    expect(clamp(lens, place, page)).toEqual(PLAIN)
  })

  it('leaves a field alone that can be seen', () => {
    expect(reveal(PLAIN, { x: 20, y: 100, width: 350, height: 40 }, covered, page)).toEqual(PLAIN)
  })

  it('shows the beginning of a field that is larger than the room', () => {
    expect(reveal(PLAIN, { x: 0, y: 150, width: 393, height: 400 }, covered, page).y).toBe(150)
  })
})
