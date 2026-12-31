import { chmod, lstat, mkdtemp, mkdir, readdir, readlink, rename, rm, stat, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { Programs, foldersIn, namesIn, type Found } from '../src/programs.ts'

vi.mock('node:fs/promises', async (original) => {
  const real = await original<typeof import('node:fs/promises')>()
  return { ...real, stat: vi.fn(real.stat), readdir: vi.fn(real.readdir), lstat: vi.fn(real.lstat), readlink: vi.fn(real.readlink) }
})

let folder = ''
let told: { turn: number; files: readonly Found[]; logged: boolean }[] = []
let programs: Programs
beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'artifacts-'))
  told = []
  programs = new Programs(folder, (turn, files, logged) => { told.push({ turn, files, logged }) })
  programs.event('turn/start', Date.now(), { turn: 4 })
})
afterEach(async () => { await rm(folder, { recursive: true, force: true }) })

const put = async (name: string, old = false): Promise<string> => {
  const path = join(folder, name)
  await writeFile(path, 'x')
  if (old) await utimes(path, 1000, 1000)
  return path
}
const pause = (): Promise<void> => new Promise((done) => { setTimeout(done, 90) })
const run = async (command: string, work: () => Promise<unknown>, output = '', failed = false): Promise<void> => {
  programs.event('tool/call', Date.now(), { callId: 'c', name: 'bash', arguments: JSON.stringify({ command }) })
  await work()
  programs.event('tool/result', Date.now(), { message: { source: { callId: 'c' }, isError: failed, content: [{ type: 'text', text: output }] } })
  await programs.settle()
}
const say = (text: string): void => { programs.event('assistant/message', Date.now(), { message: { content: [{ type: 'text', text }] } }) }
const found = (): readonly string[] => told.filter(one => !one.logged).flatMap(one => one.files.map(file => basename(file.path)))

describe('files that programs make', () => {
  it('finds a new file, even if nobody names it', async () => {
    await run('python make.py', () => put('Plan of today.pdf'))
    expect(told).toEqual([{ turn: 4, logged: false, files: [{ path: join(folder, 'Plan of today.pdf'), time: expect.any(Number) as number }] }])
  })

  it('does not take what was there before, although it is named', async () => {
    await put('old.pdf', true)
    await pause()
    await run('python read.py old.pdf', async () => {}, 'read old.pdf')
    say('I have read `old.pdf`.')
    await programs.settle()
    // It was made a moment before the program ran, so only its name and its times decide.
    expect(found()).toEqual([])
  })

  it('finds a file in another folder by the command, the output or the words of the agent', async () => {
    for (const name of ['one', 'two', 'my files']) await mkdir(join(folder, name))
    await run('cd one && python make.py', () => put('one/a.pdf'))
    await run('python make.py', () => put('two/b.png'), `Saved to ${join(folder, 'two', 'b.png')}`)
    await run('python make.py', () => put('my files/The plan.docx'), 'done')
    expect(found()).toEqual(['a.pdf', 'b.png'])
    say('It is in `my files/The plan.docx`.')
    await programs.settle()
    expect(found()).toEqual(['a.pdf', 'b.png', 'The plan.docx'])
  })

  it('finds a file that was moved here, and one that a failed command has left', async () => {
    await mkdir(join(folder, 'in'))
    const path = await put('in/scan.pdf', true)
    await pause()
    await run('mv in/scan.pdf scan.pdf', () => rename(path, join(folder, 'scan.pdf')))
    await run('make', () => put('half.csv'), 'error', true)
    expect(found()).toEqual(['scan.pdf', 'half.csv'])
  })

  it('tells about a file again only after it has changed', async () => {
    await run('python make.py', () => put('plan.pdf'), 'plan.pdf')
    await pause()
    await run('dir', async () => {}, 'plan.pdf')
    say('See plan.pdf')
    await programs.settle()
    expect(found()).toEqual(['plan.pdf'])
    await pause()
    await run('python make.py', () => put('plan.pdf'))
    expect(found()).toEqual(['plan.pdf', 'plan.pdf'])
  })

  it('leaves out programs and their folders, and what the agent has written itself', async () => {
    await mkdir(join(folder, 'node_modules'))
    await run('npm install', async () => {
      await put('node_modules/readme.md')
      await put('make.py')
    }, 'node_modules/readme.md make.py')
    programs.event('tool/call', Date.now(), { callId: 'w', name: 'write', arguments: JSON.stringify({ file_path: 'notes.md' }) })
    await put('notes.md')
    programs.event('tool/result', Date.now(), { message: { source: { callId: 'w' }, content: [] } })
    say('The notes are in notes.md.')
    await programs.settle()
    expect(found()).toEqual([])
    expect(told.map(one => [one.logged, one.files.map(file => basename(file.path))])).toEqual([[true, ['notes.md']]])
  })

  it('leaves a file to the agent that has written it, although Windows touches it once more', async () => {
    programs.event('tool/call', Date.now(), { callId: 'w', name: 'write', arguments: JSON.stringify({ file_path: 'page.html' }) })
    const path = await put('page.html')
    programs.event('tool/result', Date.now(), { message: { source: { callId: 'w' }, content: [] } })
    await pause()
    // Reading only changes nothing but the time of the last change to the file's own entry.
    await run('type page.html', async () => {
      await chmod(path, 0o444)
      await chmod(path, 0o666)
    }, 'page.html')
    say('It is in page.html.')
    await programs.settle()
    expect(found()).toEqual([])
  })

  it('never contacts another computer, whoever names it', async () => {
    const asked: string[] = []
    vi.mocked(stat).mockImplementation((path) => {
      asked.push(String(path))
      return Promise.reject(new Error('nothing there'))
    })
    vi.mocked(readdir).mockImplementation((path) => {
      asked.push(String(path))
      return Promise.reject(new Error('nothing there'))
    })
    const names = ['//evil.example/share/a.pdf', '\\\\evil.example\\share\\b.pdf', '\\\\?\\UNC\\evil.example\\c.pdf', 'file://evil.example/d.pdf']
    await run(`cd //evil.example/share && cat ${names.join(' ')}`, async () => {}, names.map(name => `"${name}" ${name}`).join('\n'))
    say(`See [this](${names[0]}) and \`${names[1]}\`.`)
    await programs.settle()
    vi.mocked(stat).mockReset()
    vi.mocked(readdir).mockReset()
    expect(asked).not.toEqual([])
    expect(asked.filter(path => /^[/\\]{2}/.test(path))).toEqual([])
  })

  it('follows a link on this computer, but none to another one, and none in a circle', async () => {
    await mkdir(join(folder, 'real'))
    await symlink(join(folder, 'real'), join(folder, 'near'), 'junction')
    await run('python make.py', () => put('real/a.pdf'), 'near/a.pdf')
    expect(found()).toEqual(['a.pdf'])

    const asked: string[] = []
    const links: Readonly<Record<string, string>> = { far: '\\\\evil.example\\share', one: join(folder, 'two'), two: join(folder, 'one') }
    const link = (path: unknown): string | undefined => links[basename(String(path))]
    const { lstat: really } = await vi.importActual<typeof import('node:fs/promises')>('node:fs/promises')
    const note = (path: unknown): Promise<never> => {
      asked.push(String(path))
      return Promise.reject(new Error('nothing there'))
    }
    vi.mocked(lstat).mockImplementation(((path: string) => {
      asked.push(path)
      return link(path) === undefined ? really(path) : Promise.resolve({ isSymbolicLink: () => true })
    }) as unknown as typeof lstat)
    vi.mocked(readlink).mockImplementation(path => Promise.resolve(link(path) ?? ''))
    vi.mocked(stat).mockImplementation(note)
    vi.mocked(readdir).mockImplementation(note)
    await run('cd far && python make.py', async () => {}, 'far/b.pdf far/sub/c.pdf one/d.pdf two')
    for (const mocked of [lstat, readlink, stat, readdir]) vi.mocked(mocked).mockReset()
    expect(asked.some(path => basename(path) === 'far')).toBe(true)
    expect(asked.filter(path => /^[/\\]{2}/.test(path) || /[/\\]far[/\\]/.test(path))).toEqual([])
  })

  it('does not look for anything when no program ran', async () => {
    await put('plan.pdf')
    say('Your plan.pdf is fine.')
    await programs.settle()
    expect(told).toEqual([])
  })
})

describe('names in texts', () => {
  it('finds them in commands, code, links and sentences', () => {
    expect(namesIn('Saved to C:\\Users\\Public\\My plan.pdf.')).toContain('C:\\Users\\Public\\My plan.pdf')
    expect(namesIn('open("C:\\\\data\\\\a.csv", "w")')).toContain('C:\\data\\a.csv')
    expect(namesIn('see [the plan](<out/The plan.html>) and `chart.png`')).toEqual(expect.arrayContaining(['out/The plan.html', 'chart.png']))
    expect(namesIn('curl -O https://example.org/files/report.pdf?x=1')).toEqual(['report.pdf'])
    expect(namesIn('read https://example.org/files/page and main.py, version 1.2')).toEqual([])
  })

  it('is quick with a long output', () => {
    const start = performance.now()
    namesIn('a'.repeat(3_000_000))
    namesIn('C:\\a'.repeat(200_000))
    namesIn('"'.repeat(300_000))
    expect(performance.now() - start).toBeLessThan(1500)
  })

  it('knows where a command goes', () => {
    expect(foldersIn('cd "C:\\my work" && python a.py; Set-Location -Path out')).toEqual(['C:\\my work', 'out'])
    expect(foldersIn('echo cd-rom')).toEqual([])
  })
})
