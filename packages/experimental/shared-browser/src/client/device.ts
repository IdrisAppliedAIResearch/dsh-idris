/** What kind of device this is. */

/**
 * Whether a finger is the main way to point: a phone or a tablet, also one that says it is a desktop computer.
 * @returns true when lists should come from below, fields open a keyboard and nothing should open by itself.
 */
export function byFinger(): boolean {
  return window.matchMedia('(pointer: coarse)').matches
}

/**
 * Whether the person's keyboard has a Command key.
 * @returns true for Apple's devices.
 */
export function isMac(): boolean {
  return /mac|iphone|ipad/i.test(navigator.platform)
}
