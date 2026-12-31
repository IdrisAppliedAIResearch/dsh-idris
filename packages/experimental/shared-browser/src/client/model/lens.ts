/** Where the picture lies on the screen: fitted into its place, zoomed and moved by fingers, clear of the keyboard. */

/** Width and height in CSS pixels. */
export interface Size { readonly width: number; readonly height: number }
/** A position in CSS pixels. */
export interface Point { readonly x: number; readonly y: number }
/** A rectangle in CSS pixels. */
export interface Rect extends Point, Size {}

/** What the person has done to the picture. `x` and `y`: the page's pixel in the top left corner. */
export interface Lens extends Point { readonly zoom: number }

/** The place for the picture. `covered`: how much of its lower end the keyboard hides. */
export interface Place extends Size { readonly covered: number }

/** The picture as a whole, not moved. */
export const PLAIN: Lens = { zoom: 1, x: 0, y: 0 }
/** The largest zoom. */
export const MAX_ZOOM = 5
/** The zoom of a double tap. */
export const TAP_ZOOM = 2.5

const between = (value: number, low: number, high: number): number => Math.max(low, Math.min(high, value))

/**
 * How large one of the page's pixels is on the screen.
 * @param place - the place for the picture.
 * @param page - the size of the page.
 * @param zoom - what the person has zoomed.
 * @returns screen pixels per page pixel.
 */
export function scaleOf(place: Size, page: Size, zoom: number): number {
  return Math.min(1, place.width / page.width, place.height / page.height) * zoom
}

/** The empty edge on the left when the page is narrower than its place. */
function edge(place: Size, page: Size, scale: number): number {
  return Math.max(0, (place.width - page.width * scale) / 2)
}

/**
 * Keep the picture within its bounds.
 * @param lens - the wanted view.
 * @param place - the place for the picture.
 * @param page - the size of the page.
 * @returns the nearest view that shows no empty space where the page has something to show.
 */
export function clamp(lens: Lens, place: Place, page: Size): Lens {
  const zoom = between(lens.zoom, 1, MAX_ZOOM)
  const scale = scaleOf(place, page, zoom)
  return {
    zoom,
    x: between(lens.x, 0, Math.max(0, page.width - place.width / scale)),
    y: between(lens.y, 0, Math.max(0, page.height - (place.height - place.covered) / scale)),
  }
}

/**
 * The page's pixel under a point of the place.
 * @param point - a point, from the top left corner of the place.
 * @param lens - the current view.
 * @param place - the place for the picture.
 * @param page - the size of the page.
 * @returns the position on the page, always inside it.
 */
export function toPage(point: Point, lens: Lens, place: Size, page: Size): Point {
  const scale = scaleOf(place, page, lens.zoom)
  return {
    x: between(lens.x + (point.x - edge(place, page, scale)) / scale, 0, page.width - 1),
    y: between(lens.y + point.y / scale, 0, page.height - 1),
  }
}

/**
 * Where a rectangle of the page lies in the place.
 * @param rect - a rectangle on the page.
 * @param lens - the current view.
 * @param place - the place for the picture.
 * @param page - the size of the page.
 * @returns the rectangle, from the top left corner of the place.
 */
export function toPlace(rect: Rect, lens: Lens, place: Size, page: Size): Rect {
  const scale = scaleOf(place, page, lens.zoom)
  return {
    x: edge(place, page, scale) + (rect.x - lens.x) * scale,
    y: (rect.y - lens.y) * scale,
    width: rect.width * scale,
    height: rect.height * scale,
  }
}

/**
 * Zoom so that the point under the fingers stays where it is.
 * @param lens - the current view.
 * @param zoom - the wanted zoom.
 * @param around - the point in the place that stays.
 * @param place - the place for the picture.
 * @param page - the size of the page.
 * @returns the new view.
 */
export function zoomTo(lens: Lens, zoom: number, around: Point, place: Place, page: Size): Lens {
  const next = between(zoom, 1, MAX_ZOOM)
  const [before, after] = [scaleOf(place, page, lens.zoom), scaleOf(place, page, next)]
  const left = (scale: number): number => (around.x - edge(place, page, scale)) / scale
  return clamp({
    zoom: next,
    x: lens.x + left(before) - left(after),
    y: lens.y + around.y / before - around.y / after,
  }, place, page)
}

/**
 * Move the picture under a finger. What the picture cannot follow is left for the page itself to scroll.
 * @param lens - the current view.
 * @param by - how far the content goes to the left and up, in screen pixels.
 * @param place - the place for the picture.
 * @param page - the size of the page.
 * @returns the new view, and the rest in page pixels.
 */
export function pan(lens: Lens, by: Point, place: Place, page: Size): { readonly lens: Lens; readonly rest: Point } {
  const scale = scaleOf(place, page, lens.zoom)
  const wanted = { zoom: lens.zoom, x: lens.x + by.x / scale, y: lens.y + by.y / scale }
  const next = clamp(wanted, place, page)
  return { lens: next, rest: { x: wanted.x - next.x, y: wanted.y - next.y } }
}

/**
 * Bring a field into the part that the keyboard leaves free, and move no more than that takes.
 * @param lens - the current view.
 * @param field - the field on the page.
 * @param place - the place for the picture.
 * @param page - the size of the page.
 * @returns the new view.
 */
export function reveal(lens: Lens, field: Rect, place: Place, page: Size): Lens {
  const scale = scaleOf(place, page, lens.zoom)
  const free = { width: place.width / scale, height: (place.height - place.covered) / scale }
  const axis = (from: number, start: number, length: number, room: number): number => {
    const air = Math.min(24 / scale, Math.max(0, (room - length) / 2))
    // A field that is larger than the room starts at its beginning.
    return Math.min(Math.max(from, start + length + air - room), Math.max(0, start - air))
  }
  return clamp({
    zoom: lens.zoom,
    x: axis(lens.x, field.x, field.width, free.width),
    y: axis(lens.y, field.y, field.height, free.height),
  }, place, page)
}
