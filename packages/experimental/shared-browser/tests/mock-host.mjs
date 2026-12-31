/**
 * Plays the PC: speaks `src/protocol.ts` and draws a page of its own, so that the tab can be worked on without a browser.
 *
 *   node tests/mock-host.mjs [port]      ws://127.0.0.1:<port>/api/shared-browser?session=anything
 *   POST /say  {"type":"agent",...}      sends any message of the contract to every view
 *   POST /state {"waiting":{...}}        changes the state and sends it
 *   GET  /heard                          everything that the views have sent, except `shown`
 *
 * The page has one field of every kind and a few buttons that ask questions. What is typed appears in the field.
 */
import { createServer } from 'node:http'
import { argv } from 'node:process'
import { deflateSync } from 'node:zlib'
import { WebSocketServer } from 'ws'

// Letters of three by five points, one number per letter, from the upper left point down to the lower right one.
const LETTERS = Object.fromEntries('A2bed B6bae C3923 D6b6e E79a7 F79a4 G396b H5bed I7497 J126a K5bad L4927 M5fed N6b6d O7b6f P7be4 Q7b79 R6bad S388e T7492 U5b6f V5b6a W5bfd X5aad Y5a92 Z72a7 07b6f 12c97 262a7 3628e 45bc9 5798e 639ef 77252 87bef 97bce'
  .split(' ').map(item => [item[0], Number.parseInt(item.slice(1), 16)]))

/** A picture as rows of colored points, with just enough to draw a page. */
class Drawing {
  constructor(width, height, scale) {
    Object.assign(this, { width: Math.round(width * scale), height: Math.round(height * scale), scale })
    this.points = Buffer.alloc(this.width * this.height * 3, 255)
  }

  box(x, y, width, height, color) {
    const [left, right] = [x, x + width].map(at => Math.max(0, Math.min(this.width, Math.round(at * this.scale))))
    const [top, bottom] = [y, y + height].map(at => Math.max(0, Math.min(this.height, Math.round(at * this.scale))))
    for (let row = top; row < bottom; row += 1) {
      for (let column = left; column < right; column += 1) this.points.set(color, (row * this.width + column) * 3)
    }
  }

  text(x, y, words, color, size = 2.4) {
    for (const [index, letter] of [...words.toUpperCase()].entries()) {
      const shape = LETTERS[letter] ?? 0
      for (let point = 0; point < 15; point += 1) {
        if (shape >> (14 - point) & 1) this.box(x + (index * 4 + point % 3) * size, y + Math.floor(point / 3) * size, size, size, color)
      }
    }
  }

  /** A PNG; browsers look at the content and not at the name of the type. */
  encode() {
    const rows = Buffer.alloc(this.height * (this.width * 3 + 1))
    for (let row = 0; row < this.height; row += 1) this.points.copy(rows, row * (this.width * 3 + 1) + 1, row * this.width * 3, (row + 1) * this.width * 3)
    const size = Buffer.alloc(13)
    size.writeUInt32BE(this.width, 0)
    size.writeUInt32BE(this.height, 4)
    size.set([8, 2, 0, 0, 0], 8)
    const chunk = (type, data) => {
      const whole = Buffer.alloc(data.length + 12)
      whole.writeUInt32BE(data.length, 0)
      whole.write(type, 4, 'latin1')
      data.copy(whole, 8)
      let sum = 0xFFFFFFFF
      for (const byte of whole.subarray(4, data.length + 8)) {
        sum ^= byte
        for (let bit = 0; bit < 8; bit += 1) sum = sum >>> 1 ^ (sum & 1 ? 0xEDB88320 : 0)
      }
      whole.writeUInt32BE((sum ^ 0xFFFFFFFF) >>> 0, data.length + 8)
      return whole
    }
    const start = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A])
    return Buffer.concat([start, chunk('IHDR', size), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))])
  }
}

const KINDS = ['text', 'password', 'email', 'number', 'code', 'multiline', 'select', 'date', 'time', 'color', 'file']
const BUTTONS = ['alert', 'confirm', 'prompt', 'leave']
const [GREY, INK, BLUE, WHITE] = [[199, 206, 216], [27, 36, 48], [11, 98, 214], [255, 255, 255]]

/** Start the pretend PC. Resolves with its port, what it has heard, and ways to speak. */
export async function mockHost(port = 0) {
  const heard = []
  const views = new Set()
  const values = {}
  let [size, top, active, sequence, asked] = [{ width: 390, height: 600, scale: 1 }, 0, undefined, 0, 0]
  let state = { phase: 'none', tabs: [], loading: false, canGoBack: false, canGoForward: false, width: 390, height: 600, agent: false }

  const items = () => [...KINDS, ...BUTTONS].map((kind, index) => ({
    kind, button: BUTTONS.includes(kind), x: 20, y: 70 + index * 80 - top, width: size.width - 40, height: 44,
  }))
  const send = (message, to = views) => { for (const view of to) view.socket.send(JSON.stringify(message)) }
  const tell = (change = {}) => {
    state = { ...state, ...change, width: size.width, height: size.height }
    send({ type: 'state', state })
  }
  const draw = () => {
    if (state.phase !== 'open') return
    const picture = new Drawing(size.width, size.height, size.scale)
    picture.text(20, 24 - top, state.tabs.find(tab => tab.id === state.tab)?.title ?? '', INK, 4)
    for (const { kind, button, x, y, width, height } of items()) {
      picture.box(x, y, width, height, button || kind === active ? BLUE : GREY)
      if (!button) {
        picture.box(x + 1.5, y + 1.5, width - 3, height - 3, WHITE)
        picture.text(x, y - 16, kind, INK)
      }
      picture.text(x + 12, y + 16, button ? kind : kind === 'password' ? 'X'.repeat((values[kind] ?? '').length) : values[kind] ?? '', button ? WHITE : INK)
    }
    sequence += 1
    const head = Buffer.from(JSON.stringify({ sequence, width: size.width, height: size.height, sharp: true }))
    const length = Buffer.alloc(4)
    length.writeUInt32BE(head.length)
    const packet = Buffer.concat([length, head, picture.encode()])
    for (const view of views) {
      // The next picture waits for "shown", as on the real PC.
      if (view.busy) view.again = true
      else if (view.visible) {
        view.busy = true
        view.socket.send(packet)
      }
    }
    send({ type: 'fields', fields: items().filter(item => !item.button).map(({ button: _button, ...field }) => field) })
  }
  const open = (address) => {
    const known = state.tabs.length === 0 ? [] : state.tabs
    const id = state.tab ?? 't1'
    const url = /^[a-z]+:/.test(address) ? address : address.includes('.') ? `https://${address}/` : address
    top = 0
    tell({ phase: 'open', tab: id, tabs: [...known.filter(tab => tab.id !== id), { id, title: 'Test page', url }], canGoBack: known.length > 0 })
    draw()
  }
  const tap = ({ x, y }) => {
    const item = items().find(candidate => x >= candidate.x && x <= candidate.x + candidate.width && y >= candidate.y && y <= candidate.y + candidate.height)
    active = item?.kind
    send({ type: 'cursor', cursor: item === undefined ? 'default' : item.button ? 'pointer' : 'text' })
    if (item === undefined) return
    const { button, ...field } = item
    const ask = more => { asked += 1; send({ type: 'ask', id: `${item.kind} ${asked}`, ...more }) }
    if (button) ask({ kind: item.kind, message: `This is the page's ${item.kind}.`, value: '', site: state.tabs.find(tab => tab.id === state.tab)?.url ?? '' })
    else if (item.kind === 'file') ask({ kind: 'file', multiple: true, accept: '' })
    else if (item.kind === 'select') {
      ask({ kind: 'select', field, multiple: false, options: ['One', 'Two', 'Three'].map(label => ({ value: label, label, selected: label === values.select, disabled: false })) })
    } else if (['date', 'time', 'color'].includes(item.kind)) {
      ask({ kind: 'value', field, value: values[item.kind] ?? { date: '2027-01-14', time: '18:30', color: '#46b3a5' }[item.kind] })
    }
  }
  const answer = {
    view: (view, { width, height, scale, visible }) => {
      size = { width, height, scale }
      view.visible = visible
      tell()
    },
    shown: (view) => { view.busy = false },
    tap: (_view, message) => { tap(message) },
    pointer: (_view, message) => { if (message.action === 'down') tap(message) },
    scroll: (_view, { dy }) => { top = Math.max(0, Math.min(70 + (KINDS.length + BUTTONS.length) * 80 - size.height, top + dy)) },
    text: (_view, { text }) => { if (active !== undefined) values[active] = (values[active] ?? '') + text },
    key: (_view, { action, key }) => { if (action === 'down' && key === 'Backspace' && active !== undefined) values[active] = [...values[active] ?? ''].slice(0, -1).join('') },
    go: (_view, { address }) => { open(address) },
    tab: (_view, { action, tab }) => { tell(action === 'show' ? { tab } : { tabs: state.tabs.filter(({ id }) => id !== tab), tab: state.tabs.find(({ id }) => id !== tab)?.id }) },
    answer: (_view, { id, accept, values: [value] }) => {
      if (accept && value !== undefined) values[id.split(' ')[0]] = value
      send({ type: 'closed', id })
    },
    copy: (view) => { send({ type: 'copied', text: values[active] ?? '' }, [view]) },
    continue: () => { tell({ waiting: undefined }) },
    end: () => {
      [state.tab, active] = []
      tell({ phase: 'none', tabs: [], canGoBack: false })
    },
  }

  const server = createServer(async (request, response) => {
    const parts = []
    for await (const part of request) parts.push(part)
    const body = parts.length === 0 ? {} : JSON.parse(Buffer.concat(parts).toString())
    if (request.url === '/say') send(body)
    else if (request.url === '/state') { tell(body); draw() }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(request.url === '/heard' ? heard : {}))
  })
  new WebSocketServer({ server, path: '/api/shared-browser' }).on('connection', (socket) => {
    const view = { socket, visible: false, busy: false, again: false }
    views.add(view)
    socket.on('close', () => { views.delete(view) })
    socket.on('message', (data, binary) => {
      if (binary) {
        const length = data.readUInt32BE(0)
        const file = JSON.parse(data.toString('utf8', 4, 4 + length))
        heard.push({ type: 'file', ...file, size: data.length - 4 - length })
        values.file = file.name
        if (file.last) send({ type: 'closed', id: file.id })
        draw()
        return
      }
      const message = JSON.parse(data.toString())
      if (message.type !== 'shown') heard.push(message)
      answer[message.type]?.(view, message)
      if (message.type !== 'shown' || view.again) {
        view.again = false
        draw()
      }
    })
    send({ type: 'state', state }, [view])
  })
  await new Promise((resolve) => { server.listen(port, '127.0.0.1', resolve) })
  return {
    port: server.address().port, heard, say: send, state: (change) => { tell(change); draw() },
    async stop() {
      for (const { socket } of views) socket.terminate()
      await new Promise((resolve) => { server.close(resolve) })
    },
  }
}

if (import.meta.main) {
  const host = await mockHost(Number(argv[2] ?? 3999))
  console.log(`ws://127.0.0.1:${host.port}/api/shared-browser`)
}
