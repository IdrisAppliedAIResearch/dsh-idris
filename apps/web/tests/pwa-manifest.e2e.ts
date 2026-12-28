import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { expect, it } from 'vitest'

const DIST_ROOT = fileURLToPath(new URL('../dist', import.meta.url))

it('ships install metadata with the built web application', async () => {
  const index = await readFile(join(DIST_ROOT, 'index.html'), 'utf8')
  expect(index).toContain('<link rel="manifest" href="./manifest.webmanifest" />')
  // iOS persists the standalone status-bar style at install time; without it
  // the home-screen web app relaunches with the default opaque white bar.
  // `black-translucent` makes the bar fully transparent so the app canvas
  // runs edge-to-edge under the system glyphs, and `viewport-fit=cover`
  // exposes the safe-area insets base.css pins #root to. The white
  // pre-paint background can show through on a slow first load; the
  // cacheable index (frontend-static max-age=300) keeps that window near
  // zero on typical relaunches.
  expect(index).toContain('<meta name="apple-mobile-web-app-capable" content="yes" />')
  expect(index).toContain('<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent" />')
  expect(index).toMatch(/name="viewport"[^>]*viewport-fit=cover/)
  // iOS ignores SVG manifest icons; the raster apple-touch-icon is the install tile.
  expect(index).toContain('<link rel="apple-touch-icon" href="./apple-touch-icon.png" />')
  const icon = await readFile(join(DIST_ROOT, 'apple-touch-icon.png'))
  expect(icon.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))
  expect(icon.length).toBeGreaterThan(1000)

  const manifest: unknown = JSON.parse(await readFile(join(DIST_ROOT, 'manifest.webmanifest'), 'utf8'))
  // No `id`: a browser resolves an explicit `id` against the start URL's origin,
  // so only an absent `id`, which defaults to the resolved `start_url`, gives
  // each mount its own identity. `public-mount.e2e.ts` reads the resolved form.
  expect(manifest).toEqual({
    name: 'DeepSeek Harness',
    short_name: 'DSH',
    start_url: './',
    scope: './',
    display: 'fullscreen',
    // The dark boot canvas; per-render theme-color metadata follows the
    // durable preference, while these static fields cover install splash and
    // Android toolbar tinting.
    background_color: '#151517',
    theme_color: '#151517',
    icons: [{
      src: 'favicon.svg',
      sizes: 'any',
      type: 'image/svg+xml',
      purpose: 'any',
    }],
  })
})

it('ships fixed-color favicons selected by document media queries', async () => {
  const index = await readFile(join(DIST_ROOT, 'index.html'), 'utf8')
  expect(index).toContain('<link rel="icon" type="image/svg+xml" href="./favicon-dark.svg" media="(prefers-color-scheme: dark)" />')
  expect(index).toContain('<link rel="icon" type="image/svg+xml" href="./favicon.svg" media="(prefers-color-scheme: light)" />')
  const light = await readFile(join(DIST_ROOT, 'favicon.svg'), 'utf8')
  const dark = await readFile(join(DIST_ROOT, 'favicon-dark.svg'), 'utf8')
  expect(light).not.toContain('<style>')
  expect(light).toContain('fill="#000"')
  expect(dark).toContain('fill="#fff"')
  expect(dark.replace('fill="#fff"', 'fill="#000"')).toBe(light)
})
