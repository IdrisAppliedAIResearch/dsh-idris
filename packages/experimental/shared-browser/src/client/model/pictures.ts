/** Turns encoded pictures into drawn ones, one after the other and never backwards. */
import type { PictureHead } from '../../protocol.ts'
import type { EncodedPicture } from './wire.ts'

/** A decoded picture; whoever holds it closes it. */
export interface Picture<Image = ImageBitmap> {
  readonly head: PictureHead
  readonly image: Image
}

/** Decodes one picture at a time. While it is busy only the newest one waits, because an older one is of no use any more. */
export class Pictures<Image extends { close(): void } = ImageBitmap> {
  private next: EncodedPicture | undefined
  private busy = false
  private round = 0

  /**
   * @param decode - decodes away from the main path.
   * @param show - draws the picture and takes over its image.
   * @param shown - told after a picture was drawn, or could not be, so that the next one is sent.
   */
  constructor(
    private readonly decode: (image: Blob) => Promise<Image>,
    private readonly show: (picture: Picture<Image>) => void,
    private readonly shown: (sequence: number) => void,
  ) {}

  /** Forget what is on its way: a new connection counts from the beginning. */
  reset(): void {
    this.round += 1
    this.next = undefined
    this.busy = false
  }

  /** @param picture - the picture that has just arrived. */
  add(picture: EncodedPicture): void {
    if (this.busy) this.next = picture
    else void this.draw(picture, this.round)
  }

  private async draw(first: EncodedPicture, round: number): Promise<void> {
    this.busy = true
    for (let picture: EncodedPicture | undefined = first; picture !== undefined; picture = this.next) {
      this.next = undefined
      let image: Image | undefined
      try {
        image = await this.decode(picture.image)
      } catch (_damaged) {
        // The picture before it stays; the answer below asks for a new one.
      }
      if (round !== this.round) {
        image?.close()
        return
      }
      if (image !== undefined) this.show({ head: picture.head, image })
      this.shown(picture.head.sequence)
    }
    this.busy = false
  }
}
