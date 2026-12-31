import type { BrowserState, HostMessage } from '../src/protocol.ts'

/** A message or file as the pretend PC has received it. */
export interface HeardMessage { readonly type: string; readonly [field: string]: unknown }

/** Start the pretend PC on a port of 127.0.0.1, or on a free one. */
export function mockHost(port?: number): Promise<{
  readonly port: number
  readonly heard: readonly HeardMessage[]
  readonly say: (message: HostMessage) => void
  readonly state: (change: Partial<BrowserState>) => void
  readonly stop: () => Promise<void>
}>
