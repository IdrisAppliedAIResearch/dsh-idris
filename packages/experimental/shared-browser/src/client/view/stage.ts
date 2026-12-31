/**
 * Draws the pictures and turns mouse, fingers and keyboards into messages.
 * Works on the DOM directly, because it runs with every picture and every touch.
 */
import { writeClipboard } from '@deepseek-ai/dsh-client-ui-primitives'
import type { PageField } from '../../protocol.ts'
import { Gestures, type Finger } from '../model/gestures.ts'
import { meaningOf, modifiersOf } from '../model/keys.ts'
import {
  PLAIN, TAP_ZOOM, clamp, pan, reveal, toPage, toPlace, zoomTo, type Lens, type Place, type Point, type Rect, type Size,
} from '../model/lens.ts'
import type { Picture } from '../model/pictures.ts'
import { Typing, type TypingStep } from '../model/typing.ts'
import type { AgentMark, BrowserView, ViewScreen } from '../model/view.ts'

/** The elements that the stage works on. */
export interface StageElements {
  /** The place for the picture; receives mouse and fingers. */
  readonly place: HTMLElement
  readonly canvas: HTMLCanvasElement
  /** The agent's mark. */
  readonly mark: HTMLElement
  /** Hidden input for a single line, also for passwords. Used by phones only. */
  readonly line: HTMLInputElement
  /** Hidden input for everything else, and for real keyboards. */
  readonly area: HTMLTextAreaElement
}

/** What the stage has to know about the device and its surroundings. */
export interface StageOptions {
  /** Fingers are the main way to point. */
  readonly touch: boolean
  readonly mac: boolean
  /** Give the keyboard back: the person wants to leave the picture. */
  readonly leave: () => void
}

/** A page is never made narrower than this; a narrower place shows it smaller. */
const NARROWEST = 320
const LOWEST = 200
/** More pixels than this cost time and are hardly seen. */
const SHARPEST = 2
const MARK_MS = 700
const GLIDE_MS = 220
/** Fingers are less exact than fields are drawn. */
const FIELD_AIR = 6
const LINE_PIXELS = 16
/** By the numbers that mouse events use. */
const BUTTONS: readonly ('left' | 'middle' | 'right')[] = ['left', 'middle', 'right']
/** No new picture for this long after a scroll: the page is at its end. */
const STILL_MS = 800
const TYPED: ReadonlySet<PageField['kind']> = new Set(['text', 'multiline', 'password', 'email', 'number', 'tel', 'url', 'search', 'code'])

/** Keyboards for fields that do not ask for one themselves. A code may have letters, so it gets the ordinary one. */
const INPUT_MODES: Partial<Record<PageField['kind'], string>> = {
  email: 'email', number: 'decimal', tel: 'tel', url: 'url', search: 'search',
}
/** The CSS cursors that a page may show here; anything else, such as an image, is left out. */
const CURSORS: ReadonlySet<string> = new Set([
  'none', 'context-menu', 'help', 'pointer', 'progress', 'wait', 'cell', 'crosshair', 'text', 'vertical-text', 'alias', 'copy', 'move',
  'no-drop', 'not-allowed', 'grab', 'grabbing', 'all-scroll', 'zoom-in', 'zoom-out', 'col-resize', 'row-resize',
  ...['n', 'e', 's', 'w', 'ne', 'nw', 'se', 'sw', 'ew', 'ns', 'nesw', 'nwse'].map(way => `${way}-resize`),
])

const frame = (callback: (time: number) => void): (() => void) => {
  const id = requestAnimationFrame(callback)
  return () => { cancelAnimationFrame(id) }
}

const inside = (point: Point, rect: Rect, air: number): boolean =>
  point.x >= rect.x - air && point.x <= rect.x + rect.width + air && point.y >= rect.y - air && point.y <= rect.y + rect.height + air

function facts(event: KeyboardEvent): Parameters<typeof meaningOf>[0] {
  const { key, code, altKey, ctrlKey, metaKey, shiftKey } = event
  return { key, code, altKey, ctrlKey, metaKey, shiftKey, altGraph: event.getModifierState('AltGraph') }
}

/** The working part of the picture, from mount to unmount. */
export class Stage implements ViewScreen {
  private readonly off = new AbortController()
  private readonly observer: ResizeObserver
  private readonly gestures: Gestures
  private readonly typing = new Typing()
  private readonly detach: () => void
  private readonly pressed = new Map<string, { readonly key: string; readonly code: string }>()
  private current: Picture | undefined
  private lens: Lens = PLAIN
  private place: Place = { width: 0, height: 0, covered: 0 }
  private origin: Point = { x: 0, y: 0 }
  private field: PageField | undefined
  private byTouch = false
  private movedAt = 0
  private composing = false
  private button: 'left' | 'middle' | 'right' | undefined
  private pointer: { readonly at: Point; readonly modifiers: number } | undefined
  private scroll: { readonly at: Point; readonly x: number; readonly y: number } | undefined
  private flushing: (() => void) | undefined
  private gliding: (() => void) | undefined
  private marking: ReturnType<typeof setTimeout> | undefined

  /**
   * @param elements - the elements of one mounted tab.
   * @param view - the model that receives everything.
   * @param options - the device and the way out.
   */
  constructor(private readonly elements: StageElements, private readonly view: BrowserView, private readonly options: StageOptions) {
    this.gestures = new Gestures({
      tap: (at) => { this.tap(at) },
      tapAgain: (at) => { this.tapAgain(at) },
      drag: (by, at) => { this.drag(by, at) },
      pinch: (factor, at, by) => {
        if (this.page === undefined) return
        const zoomed = zoomTo(this.lens, this.lens.zoom * factor, at, this.place, this.page)
        this.look(pan(zoomed, by, this.place, this.page).lens)
      },
    }, { frame, still: () => performance.now() - this.movedAt > STILL_MS })
    this.observer = new ResizeObserver(() => { this.measure() })
    this.observer.observe(elements.place)
    this.listen()
    this.measure()
    this.detach = view.attach(this)
  }

  /** Release everything. */
  dispose(): void {
    this.detach()
    this.observer.disconnect()
    this.gestures.cancel()
    this.off.abort()
    this.flushing?.()
    this.gliding?.()
    clearTimeout(this.marking)
    this.current = undefined
  }

  /** @param picture - the newest picture; its image stays with the model. */
  picture(picture: Picture): void {
    const [before, after] = [this.page, picture.head]
    this.current = picture
    this.movedAt = performance.now()
    if (before?.width !== after.width || before.height !== after.height) this.lens = clamp(this.lens, this.place, after)
    this.paint()
  }

  /** @param mark - where the agent has just done something. */
  mark(mark: AgentMark): void {
    if (this.page === undefined || !(mark.width > 0 && mark.height > 0)) return
    const { mark: element } = this.elements
    const rect = toPlace(mark, this.lens, this.place, this.page)
    const [left, top] = [Math.max(2, rect.x - 4), Math.max(2, rect.y - 4)]
    element.style.left = `${left}px`
    element.style.top = `${top}px`
    element.style.width = `${Math.min(this.place.width - 2, rect.x + rect.width + 4) - left}px`
    element.style.height = `${Math.min(this.place.height - 2, rect.y + rect.height + 4) - top}px`
    element.removeAttribute('data-shown')
    // Reading the size starts the motion again for a second mark right after the first.
    void element.offsetWidth
    element.setAttribute('data-shown', '')
    clearTimeout(this.marking)
    this.marking = setTimeout(() => { element.removeAttribute('data-shown') }, MARK_MS)
  }

  /** The page is another one: show it whole. */
  home(): void {
    this.gestures.cancel()
    this.look(PLAIN)
  }

  /** There is nothing to show any more. */
  clear(): void {
    this.current = undefined
    this.home()
  }

  /** @param cursor - the cursor that the page wants. */
  cursor(cursor: string): void {
    this.elements.place.style.cursor = CURSORS.has(cursor) ? cursor : 'default'
  }

  /** Let a real keyboard write into the page. */
  focus(): void {
    this.byTouch = false
    this.elements.area.focus({ preventScroll: true })
  }

  /** Close the keyboard of a phone. */
  blur(): void {
    this.elements.line.blur()
    this.elements.area.blur()
  }

  /**
   * @param field - a field on the page.
   * @returns where it is in the window, for something that belongs next to it.
   */
  onScreen(field: Rect): DOMRect {
    const box = this.elements.place.getBoundingClientRect()
    if (this.page === undefined) return new DOMRect(box.x, box.y, 0, 0)
    const rect = toPlace(field, this.lens, this.place, this.page)
    return new DOMRect(box.x + rect.x, box.y + rect.y, rect.width, rect.height)
  }

  private get page(): Size | undefined { return this.current?.head }

  private listen(): void {
    const { place, line, area } = this.elements
    const { signal } = this.off
    const active = { signal, passive: false }
    place.addEventListener('touchstart', (event) => {
      this.measureOrigin()
      this.gestures.down(this.fingers(event), event.timeStamp)
    }, active)
    place.addEventListener('touchmove', (event) => {
      event.preventDefault()
      this.gestures.move(this.fingers(event), event.timeStamp)
    }, active)
    place.addEventListener('touchend', (event) => {
      // The page gets its time to follow before it counts as standing still.
      this.movedAt = performance.now()
      this.gestures.up(this.fingers(event), event.timeStamp)
      // Otherwise the phone follows with a made-up mouse click, which takes the focus away again.
      if (event.cancelable) event.preventDefault()
    }, active)
    place.addEventListener('touchcancel', () => { this.gestures.cancel() }, { signal })
    place.addEventListener('mousedown', (event) => { this.mouseDown(event) }, { signal })
    place.addEventListener('mousemove', (event) => { if (this.button === undefined) this.mouseMove(event) }, { signal })
    // A drag goes on outside the picture and ends wherever the button comes up.
    window.addEventListener('mousemove', (event) => { if (this.button !== undefined) this.mouseMove(event) }, { signal })
    window.addEventListener('mouseup', (event) => { this.mouseUp(event) }, { signal })
    place.addEventListener('contextmenu', (event) => { event.preventDefault() }, { signal })
    place.addEventListener('wheel', (event) => { this.wheel(event) }, active)
    for (const input of [line, area]) this.listenTo(input, signal)
    document.addEventListener('selectionchange', () => { this.caretMoved() }, { signal })
    window.visualViewport?.addEventListener('resize', () => { this.measure() }, { signal })
    window.visualViewport?.addEventListener('scroll', () => { this.measure() }, { signal })
  }

  private listenTo(input: HTMLInputElement | HTMLTextAreaElement, signal: AbortSignal): void {
    // The overloads of a union of elements need one name for the event type.
    const element: HTMLElement = input
    const settle = (): void => {
      this.composing = false
      element.removeAttribute('data-composing')
    }
    element.addEventListener('keydown', (event) => { this.keyDown(event, input) }, { signal })
    element.addEventListener('keyup', (event) => { this.keyUp(event) }, { signal })
    element.addEventListener('input', () => { this.typed(input) }, { signal })
    element.addEventListener('compositionstart', () => {
      this.composing = true
      if (!this.byTouch) element.setAttribute('data-composing', '')
    }, { signal })
    element.addEventListener('compositionend', () => { settle(); this.typed(input) }, { signal })
    element.addEventListener('paste', (event) => {
      event.preventDefault()
      this.write(event.clipboardData?.getData('text/plain') ?? '')
    }, { signal })
    element.addEventListener('focus', () => { this.startOver(input) }, { signal })
    element.addEventListener('blur', () => {
      this.release()
      settle()
      this.field = undefined
      this.startOver(input)
    }, { signal })
  }

  // Size and drawing

  private measureOrigin(): DOMRect {
    const box = this.elements.place.getBoundingClientRect()
    this.origin = { x: box.x, y: box.y }
    return box
  }

  private measure(): void {
    const box = this.measureOrigin()
    if (box.width === 0 || box.height === 0) return
    const { visualViewport } = window
    const typing = this.typingInto() !== undefined
    // An iPhone may push the whole page up for its keyboard. Everything here makes room by itself, so it is brought back.
    if (typing && visualViewport !== null && visualViewport.offsetTop > 0) window.scrollTo(0, 0)
    const bottom = visualViewport === null || visualViewport.scale > 1.01 ? Infinity : visualViewport.offsetTop + visualViewport.height
    const covered = Math.max(0, Math.min(box.height - 40, Math.round(box.bottom - bottom)))
    const before = this.place
    this.place = { width: box.width, height: box.height, covered }
    // Sheets from below have to know this as well.
    this.elements.place.parentElement?.style.setProperty('--covered', `${covered}px`)
    this.elements.place.parentElement?.toggleAttribute('data-covered', covered > 0)
    if (box.width !== before.width || box.height !== before.height) {
      this.view.resize({
        width: Math.max(NARROWEST, Math.round(box.width)),
        height: Math.max(LOWEST, Math.round(box.height)),
        scale: Math.min(SHARPEST, window.devicePixelRatio),
        touch: this.options.touch,
      })
    }
    if (this.page === undefined) return
    if (covered !== before.covered && typing && this.field !== undefined) this.glide(reveal(this.lens, this.field, this.place, this.page))
    else if (covered < before.covered) this.glide(clamp(this.lens, this.place, this.page))
    else this.look(clamp(this.lens, this.place, this.page))
  }

  private look(lens: Lens): void {
    this.gliding?.()
    this.gliding = undefined
    this.lens = lens
    this.paint()
  }

  private glide(to: Lens): void {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
      this.look(to)
      return
    }
    this.gliding?.()
    const from = this.lens
    let begin: number | undefined
    const step = (now: number): void => {
      begin ??= now
      const part = Math.min(1, (now - begin) / GLIDE_MS)
      const eased = 1 - (1 - part) ** 3
      const mix = (a: number, b: number): number => a + (b - a) * eased
      this.lens = { zoom: mix(from.zoom, to.zoom), x: mix(from.x, to.x), y: mix(from.y, to.y) }
      this.paint()
      this.gliding = part < 1 ? frame(step) : undefined
    }
    this.gliding = frame(step)
  }

  private paint(): void {
    const { canvas } = this.elements
    const ratio = Math.min(SHARPEST, window.devicePixelRatio)
    const [width, height] = [Math.round(this.place.width * ratio), Math.round(this.place.height * ratio)]
    if (canvas.width !== width) canvas.width = width
    if (canvas.height !== height) canvas.height = height
    const pen = canvas.getContext('2d')
    if (pen === null || width === 0 || height === 0) return
    pen.clearRect(0, 0, width, height)
    if (this.current === undefined) return
    const { head, image } = this.current
    const rect = toPlace({ x: 0, y: 0, width: head.width, height: head.height }, this.lens, this.place, head)
    pen.imageSmoothingQuality = 'high'
    const onto = (length: number): number => Math.round(length * ratio)
    pen.drawImage(image, onto(rect.x), onto(rect.y), onto(rect.width), onto(rect.height))
  }

  // Fingers

  private fingers(event: TouchEvent): Finger[] {
    return [...event.touches].map(touch => ({ id: touch.identifier, x: touch.clientX - this.origin.x, y: touch.clientY - this.origin.y }))
  }

  private at(point: Point): Point | undefined {
    if (this.page === undefined) return undefined
    const { x, y } = toPage(point, this.lens, this.place, this.page)
    return { x: Math.round(x * 10) / 10, y: Math.round(y * 10) / 10 }
  }

  private fieldAt(point: Point): PageField | undefined {
    const { fields } = this.view
    // A field that is hit exactly comes before one that is only close; the last one lies on top.
    const hit = (air: number): PageField | undefined => fields.filter(field => inside(point, field, air)).at(-1)
    return hit(0) ?? hit(FIELD_AIR)
  }

  private tap(at: Point, count = 1): void {
    const point = this.at(at)
    if (point === undefined) return
    this.view.send({ type: 'tap', ...point, count })
    const field = this.fieldAt(point)
    if (field !== undefined && TYPED.has(field.kind)) this.openKeyboard(field, at)
    else if (this.options.touch) this.blur()
    // A laptop with a touch screen has its keyboard at hand.
    else this.focus()
  }

  private tapAgain(at: Point): void {
    const point = this.at(at)
    if (point === undefined || this.page === undefined) return
    const field = this.fieldAt(point)
    // Two quick touches on a button, such as a digit of a PIN, are two touches.
    if (field !== undefined || this.view.state.getSnapshot().cursor === 'pointer') {
      this.tap(at, field !== undefined && TYPED.has(field.kind) ? 2 : 1)
      return
    }
    const whole = this.lens.zoom <= 1.05
    this.glide(zoomTo(this.lens, whole ? TAP_ZOOM : 1, at, this.place, this.page))
  }

  private drag(by: Point, at: Point): void {
    if (this.page === undefined) return
    const { lens, rest } = pan(this.lens, by, this.place, this.page)
    if (lens.x !== this.lens.x || lens.y !== this.lens.y) {
      this.movedAt = performance.now()
      this.look(lens)
    }
    if (rest.x === 0 && rest.y === 0) return
    const point = this.at(at)
    if (point === undefined) return
    this.scroll = { at: point, x: (this.scroll?.x ?? 0) + rest.x, y: (this.scroll?.y ?? 0) + rest.y }
    this.soon()
  }

  // Mouse

  private mousePoint(event: MouseEvent): Point | undefined {
    this.measureOrigin()
    return this.at({ x: event.clientX - this.origin.x, y: event.clientY - this.origin.y })
  }

  private mouseDown(event: MouseEvent): void {
    // Without this the picture would lose the focus to the empty page.
    event.preventDefault()
    const point = this.mousePoint(event)
    const button = BUTTONS.at(event.button)
    if (point === undefined || button === undefined) return
    this.placeInput(this.elements.area, { x: event.clientX - this.origin.x, y: event.clientY - this.origin.y })
    this.focus()
    this.startOver(this.elements.area)
    this.pointer = undefined
    this.button = button
    this.view.send({ type: 'pointer', action: 'down', ...point, button, count: Math.max(1, event.detail), modifiers: modifiersOf(event, this.options.mac) })
  }

  private mouseMove(event: MouseEvent): void {
    const at = this.mousePoint(event)
    if (at === undefined) return
    this.pointer = { at, modifiers: modifiersOf(event, this.options.mac) }
    this.soon()
  }

  private mouseUp(event: MouseEvent): void {
    const { button } = this
    if (button === undefined) return
    this.flush()
    this.button = undefined
    const point = this.mousePoint(event)
    if (point === undefined) return
    this.view.send({ type: 'pointer', action: 'up', ...point, button, count: Math.max(1, event.detail), modifiers: modifiersOf(event, this.options.mac) })
  }

  private wheel(event: WheelEvent): void {
    event.preventDefault()
    this.measureOrigin()
    const at = { x: event.clientX - this.origin.x, y: event.clientY - this.origin.y }
    // Two fingers that spread on a trackpad arrive like this.
    if (event.ctrlKey) {
      if (this.page !== undefined) this.look(zoomTo(this.lens, this.lens.zoom * Math.exp(-event.deltaY / 100), at, this.place, this.page))
      return
    }
    const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? LINE_PIXELS
      : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? this.place.height : 1
    const [x, y] = event.shiftKey && event.deltaX === 0 ? [event.deltaY, 0] : [event.deltaX, event.deltaY]
    this.drag({ x: x * unit, y: y * unit }, at)
  }

  /** Moves and scrolling go out once per picture of the screen, not with every event. */
  private soon(): void {
    this.flushing ??= frame(() => { this.flushing = undefined; this.flush() })
  }

  private flush(): void {
    this.flushing?.()
    this.flushing = undefined
    if (this.pointer !== undefined) {
      const { at, modifiers } = this.pointer
      this.pointer = undefined
      this.view.send({ type: 'pointer', action: 'move', ...at, button: this.button ?? 'none', count: 0, modifiers })
    }
    if (this.scroll === undefined) return
    const { at, x, y } = this.scroll
    const [dx, dy] = [Math.trunc(x), Math.trunc(y)]
    // Parts of a pixel wait for the next time.
    this.scroll = { at, x: x - dx, y: y - dy }
    if (dx !== 0 || dy !== 0) this.view.send({ type: 'scroll', ...at, dx, dy })
  }

  // Keyboards

  private typingInto(): HTMLInputElement | HTMLTextAreaElement | undefined {
    const { line, area } = this.elements
    return document.activeElement === line ? line : document.activeElement === area ? area : undefined
  }

  /**
   * Must run within the touch itself. The input lies at the upper end, where no keyboard reaches,
   * so the phone has no reason to move the page.
   */
  private openKeyboard(field: PageField, at: Point): void {
    const { line, area } = this.elements
    const input = field.kind === 'multiline' ? area : line
    const active = this.typingInto()
    const wanted = {
      type: field.kind === 'password' ? 'password' : 'text',
      // No phone has a minus on its keyboard for numbers.
      inputmode: field.mode ?? (field.negative ? 'text' : INPUT_MODES[field.kind] ?? 'text'),
      autocapitalize: field.kind === 'multiline' && !field.literal ? 'sentences' : 'none',
      autocorrect: ['text', 'multiline', 'search'].includes(field.kind) && !field.literal ? 'on' : 'off',
      enterkeyhint: field.kind === 'multiline' ? 'enter' : field.kind === 'search' ? 'search' : 'go',
      // Lets an iPhone offer the code from a text message.
      autocomplete: field.kind === 'code' ? 'one-time-code' : 'off',
    }
    const settings = Object.entries(wanted).filter(([name]) => input === line || name !== 'type')
    const changes = input !== active || settings.some(([name, value]) => input.getAttribute(name) !== value)
    // A phone looks at these only when the input gets the focus.
    if (changes) active?.blur()
    for (const [name, value] of settings) input.setAttribute(name, value)
    this.byTouch = true
    this.placeInput(input, { x: Math.min(at.x, this.place.width - 40), y: Math.min(at.y, 24) })
    if (changes) input.focus({ preventScroll: true })
    this.field = field
    this.startOver(input)
    if (this.place.covered > 0 && this.page !== undefined) this.glide(reveal(this.lens, field, this.place, this.page))
  }

  private placeInput(input: HTMLElement, at: Point): void {
    input.style.left = `${at.x}px`
    input.style.top = `${at.y}px`
  }

  private startOver(input: HTMLInputElement | HTMLTextAreaElement): void {
    if (input.value !== '') input.value = ''
    this.typing.reset()
  }

  private typed(input: HTMLInputElement | HTMLTextAreaElement): void {
    if (this.composing) return
    this.perform(this.typing.change(input.value, input.selectionStart ?? input.value.length))
    // A phone needs the words before the cursor to correct them. A real keyboard does not.
    if (!this.byTouch || input.value.includes('\n')) this.startOver(input)
  }

  private caretMoved(): void {
    const input = this.typingInto()
    if (input === undefined || !this.byTouch || this.composing) return
    const { selectionStart, selectionEnd, value } = input
    if (selectionStart === null || selectionStart !== selectionEnd) return
    // When the text has changed as well, `input` tells both.
    if (value === this.typing.text) this.perform(this.typing.move(selectionStart))
  }

  private perform(steps: readonly TypingStep[]): void {
    const keys = { back: 'Backspace', left: 'ArrowLeft', right: 'ArrowRight' } as const
    for (const step of steps) {
      if (step.type === 'text') this.view.send({ type: 'text', text: step.text })
      else if (step.type === 'enter') this.press('Enter', 'Enter')
      else for (let count = 0; count < step.times; count += 1) this.press(keys[step.type], keys[step.type])
    }
  }

  private press(key: string, code: string, modifiers = 0): void {
    this.view.send({ type: 'key', action: 'down', key, code, modifiers, repeat: false })
    this.view.send({ type: 'key', action: 'up', key, code, modifiers, repeat: false })
  }

  private write(text: string): void {
    if (text !== '') this.view.send({ type: 'text', text: text.replaceAll(/\r\n?/g, '\n') })
  }

  private keyDown(event: KeyboardEvent, input: HTMLInputElement | HTMLTextAreaElement): void {
    // The page has the keyboard now, so DSH's own shortcuts rest.
    event.stopPropagation()
    // oxlint-disable-next-line typescript/no-deprecated -- Safari reports the key that ends a composition only like this.
    if (event.isComposing || event.keyCode === 229) return
    const { mac } = this.options
    const meaning = meaningOf(facts(event), mac)
    if (meaning === 'write' || meaning === 'paste' || meaning === 'none') return
    // The input does these by itself, and tells afterwards.
    if (this.byTouch && event.key === 'Backspace' && !this.typing.atStart) return
    if (this.byTouch && event.key === 'Enter' && input === this.elements.area) return
    event.preventDefault()
    if (meaning === 'leave') this.options.leave()
    else if (meaning === 'copy' || meaning === 'cut') {
      this.copy()
      if (meaning === 'cut') this.press(event.key, event.code, modifiersOf(event, mac))
    } else if (meaning === 'press') this.hold(event, input)
    else this.view.steer(meaning)
  }

  private hold(event: KeyboardEvent, input: HTMLInputElement | HTMLTextAreaElement): void {
    const { key, code } = event
    const modifiers = modifiersOf(event, this.options.mac)
    this.view.send({ type: 'key', action: 'down', key, code, modifiers, repeat: event.repeat })
    // A Mac never tells that a key comes up while Command is held.
    if (event.metaKey) this.view.send({ type: 'key', action: 'up', key, code, modifiers, repeat: false })
    else this.pressed.set(code, { key, code })
    this.startOver(input)
  }

  private keyUp(event: KeyboardEvent): void {
    event.stopPropagation()
    const held = this.pressed.get(event.code)
    if (held === undefined) return
    this.pressed.delete(event.code)
    this.view.send({ type: 'key', action: 'up', ...held, modifiers: modifiersOf(event, this.options.mac), repeat: false })
  }

  /** Nothing stays pressed on the page when the keyboard goes elsewhere. */
  private release(): void {
    for (const held of this.pressed.values()) this.view.send({ type: 'key', action: 'up', ...held, modifiers: 0, repeat: false })
    this.pressed.clear()
  }

  /** The clipboard opens only within the key press, but the text comes later, so it gets a promise. */
  private copy(): void {
    const text = this.view.copy()
    const later = (): void => { void text.then((value) => { if (value !== undefined && value !== '') void writeClipboard(value) }) }
    if (typeof ClipboardItem === 'undefined' || !('clipboard' in navigator)) {
      later()
      return
    }
    const item = text.then((value) => {
      if (value === undefined || value === '') throw new Error('nothing is selected')
      return new Blob([value], { type: 'text/plain' })
    })
    navigator.clipboard.write([new ClipboardItem({ 'text/plain': item })]).catch(later)
  }
}
