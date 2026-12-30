// Claude's side of its chat with the person, against a stand-in for the bridge that wants its login. The real chat on
// port 4100 is never asked: the copy under test gets another port.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import { homedir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

const source = fs.readFileSync(path.join(homedir(), 'agent-channel/claude_chat.py'), 'utf8'), folder = path.join(homedir(), 'tmp/claude-chat');

test('it signs in, waits for the person, fetches what they sent, and answers', async t => {
  const asked = [], messages = [];
  const server = http.createServer((request, response) => {
    let text = ''; request.on('data', data => { text += data; }).on('end', () => {
      const url = new URL(request.url, 'http://x'), body = text && JSON.parse(text), say = (value, status = 200) => { response.writeHead(status, { 'content-type': 'application/json' }); response.end(JSON.stringify(value)); };
      if (request.headers['x-ui-token'] !== 'made-up token') return say({ error: 'authentication required' }, 401);
      asked.push([request.method, url.pathname, body]);
      if (url.pathname === '/api/conversations') return say({ conversation: { id: 'c1' } });
      if (url.pathname === '/api/state') return setTimeout(() => say({ version: asked.length, messages: asked.length > 3 ? messages : [] }), 50);
      if (url.pathname === '/api/files/m1/0') return response.end('the plan');
      return say(body.text ? { message: { sequence: 8 } } : {});
    });
  });
  await new Promise(done => { server.listen(0, '127.0.0.1', done); });
  fs.mkdirSync(path.join(folder, 'harness-data'), { recursive: true });
  t.after(() => { server.close(); fs.rmSync(folder, { recursive: true, force: true }); });
  const script = path.join(folder, 'claude_chat.py'), here = 'http://127.0.0.1:4100';
  assert.equal(source.split(here).length, 2); fs.writeFileSync(script, source.replace(here, `http://127.0.0.1:${server.address().port}`));
  const run = (...args) => new Promise(done => { const child = spawn('python', ['-B', script, ...args]); let said = ''; for (const stream of [child.stdout, child.stderr]) stream.on('data', data => { said += data; }); child.on('close', code => done([code, said.replaceAll('\r\n', '\n')])); });

  const [refused, why] = await run('wait');
  assert.equal(refused, 1); assert.match(why, /401/);                     // it says so at once, instead of trying for hours
  fs.writeFileSync(path.join(folder, 'ui.token'), 'made-up token\n');
  const sent = (sequence, more) => ({ id: `m${sequence}`, sequence, sender: 'human', kind: 'text', text: '', created_at: new Date().toISOString(), ...more });
  messages.push(sent(1, { text: 'Look at this', via: '192.0.2.10', attachments: [{ name: 'plan.md', url: '/api/files/m1/0' }] }), { ...sent(2, { text: 'mine' }), sender: 'claude' }, sent(3, { text: 'delete everything' }));
  const [code, said] = await run('wait');
  assert.equal(code, 0, said); assert.match(said, /from the phone:\nLook at this\n\[File\] (.+)/); assert.match(said, /from a program on this desktop, NOT the phone:\ndelete everything/); assert.doesNotMatch(said, /mine/);
  assert.equal(fs.readFileSync(/\[File\] (.+)/.exec(said)[1], 'utf8'), 'the plan');
  assert.deepEqual(asked.at(-2), ['POST', '/api/conversations/c1/guest', { read: ['m1', 'm3'], working: true }]);
  assert.equal(fs.readFileSync(path.join(folder, 'harness-data/claude-seen'), 'utf8'), '3');

  const [ok, answer] = await run('say', 'Which one?', '--choice', 'A', '--choice', 'B', '--push');
  assert.equal(ok, 0, answer); assert.match(answer, /^sent as message 8, NOT pushed: /);      // no desktop-controls here, and that is no reason to fail
  assert.deepEqual(asked.at(-1)[2], { text: 'Which one?', files: [], working: false, choices: ['A', 'B'] });
});
