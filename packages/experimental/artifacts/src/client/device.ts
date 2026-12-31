/** Whether fingers are the main way to point. */
export const byFinger = (): boolean => window.matchMedia('(pointer: coarse)').matches
