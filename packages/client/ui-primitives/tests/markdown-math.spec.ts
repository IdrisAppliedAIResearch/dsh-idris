/**
 * Dollar-sign prices in prose must stay literal in the settled markdown arm
 * (single-$ inline math by default turned "$31 ... $12.50" runs
 * into nowrap KaTeX spans -- spaced italic serif with collapsed spaces that
 * stretched the chat column sideways). Real TeX keeps working through the
 * compatibility delimiters: '\( \)' inline and '$$' display.
 */
import { describe, expect, it } from 'vitest'
import { parseGfm, parseGfmWithMath } from '../src/markdown/parse.ts'

function nodeTypes(node: unknown, out: string[] = []): string[] {
  if (node === null || typeof node !== 'object') return out
  const record = node as { type?: unknown; children?: unknown }
  if (typeof record.type === 'string') out.push(record.type)
  if (Array.isArray(record.children)) for (const child of record.children) nodeTypes(child, out)
  return out
}

describe('settled math grammar (parseGfmWithMath)', () => {
  it('keeps a price run between two single-$ amounts as literal text', () => {
    const types = nodeTypes(parseGfmWithMath(
      '- **~$31 total:** backpack 25L + the small bag ($12.50) — both in stock.\n',
    ))
    expect(types).not.toContain('inlineMath')
    expect(types).not.toContain('math')
  })

  it('keeps the reproduced table row literal', () => {
    const types = nodeTypes(parseGfmWithMath(
      '| **Backpack 25L** | **$18.75** | the only one that fits |\n| **Dry bag 28L** | **$64** | waterproof |\n',
    ))
    expect(types).not.toContain('inlineMath')
  })

  it('still renders backslash-delimited inline math', () => {
    expect(nodeTypes(parseGfmWithMath('energy \\(E=mc^2\\) here'))).toContain('inlineMath')
  })

  it('still renders display math with $$', () => {
    expect(nodeTypes(parseGfmWithMath('$$\nx^2 + y^2 = z^2\n$$\n'))).toContain('math')
  })
})

describe('streaming grammar (parseGfm)', () => {
  it('has no math nodes at all (unchanged behavior)', () => {
    const types = nodeTypes(parseGfm('costs $12.50 today and $18.75 tomorrow'))
    expect(types).not.toContain('inlineMath')
    expect(types).not.toContain('math')
  })
})
