// node stop-node.mjs <pid> [seconds]
//
// Asks a Node.js program of the same user, such as DSH, to end by itself and tidy up, as SIGTERM does on Linux.
// Windows has no such signal: ending a program there means killing it, and DSH then leaves its temporary folders
// behind. So this opens Node's own debugging port for a moment and lets the program deliver the signal to itself.
//
// Exit code 0: it has ended. 1: it has not, so the caller has to kill it.
const pid = Number(process.argv[2]);
const deadline = Date.now() + (Number(process.argv[3]) || 8) * 1000;
const pause = ms => new Promise(done => { setTimeout(done, ms); });
const alive = () => { try { process.kill(pid, 0); return true; } catch { return false; } };

async function ask() {
  process._debugProcess(pid);
  let address;
  while (address === undefined && Date.now() < deadline) {
    const programs = await fetch('http://127.0.0.1:9229/json/list').then(answer => answer.json()).catch(() => []);
    address = programs[0]?.webSocketDebuggerUrl;
    if (address === undefined) await pause(50);
  }
  const socket = new WebSocket(address);
  await new Promise((done, failed) => { socket.onopen = done; socket.onerror = failed; });
  // Another program may already use that port, so it checks who it is.
  socket.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: `process.pid === ${pid} && setTimeout(() => process.emit('SIGTERM'), 50) && 'asked'` } }));
  const said = await new Promise(done => { socket.onmessage = event => { done(JSON.parse(event.data).result?.result?.value); }; });
  socket.close();
  if (said !== 'asked') throw new Error('another program answered');
}

if (!Number.isInteger(pid) || pid <= 0) {
  console.error('usage: node stop-node.mjs <pid> [seconds]');
  process.exit(2);
}
if (alive()) await ask().catch(error => { console.error(`could not ask ${pid} to stop: ${error.message}`); process.exit(1); });
while (alive() && Date.now() < deadline) await pause(50);
process.exit(alive() ? 1 : 0);
