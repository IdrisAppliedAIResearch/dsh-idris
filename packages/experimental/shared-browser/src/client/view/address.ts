/** What the address line shows while nobody types in it. */

/**
 * The website behind an address, to name who asks something.
 * @param url - the page's address.
 * @returns the host, or nothing for a page that belongs to no website and could call itself anything.
 */
export function siteOf(url: string): string {
  return /^https?:/i.test(url) ? shortAddress(url) : ''
}

/**
 * The address for the browser of the device in front of the person.
 * @param url - the page's address. A website decides what it is, so only websites count.
 * @returns the whole address, or nothing if it is not the address of a website.
 */
export function outsideOf(url: string): string | undefined {
  try {
    const { protocol, href } = new URL(url)
    return protocol === 'https:' || protocol === 'http:' ? href : undefined
  } catch (_noUrl) {
    return undefined
  }
}

/**
 * The part of an address that says where one is.
 * @param url - the page's address.
 * @returns the host without "www.", or the address itself where there is no host; nothing for an empty page.
 */
export function shortAddress(url: string): string {
  if (url === '' || /^(?:about|chrome-error):/.test(url)) return ''
  try {
    const { host } = new URL(url)
    return host === '' ? url : host.replace(/^www\./, '')
  } catch (_noUrl) {
    return url
  }
}
