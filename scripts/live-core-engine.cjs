// Relay's engine, exactly as the app runs it (dist/app-engine.js), started outside the app by scripts/live-core.mjs.
// The app starts the engine as an Electron utility process and talks to it over `process.parentPort` and a message
// port for each window. Here the same bundle runs as a plain Node child, and both are stood in for by Node's own
// channel to the script: what the main process would say comes in as { to: 'parent' }, what a window would ask as
// { to: 'port' }, and everything the engine says goes back marked with which of the two it was said to.
const { EventEmitter } = require('node:events');
const path = require('node:path');

// (the app's engine is not run "as Node": what it starts, agents and the project's own commands, must not be told to be)
delete process.env.ELECTRON_RUN_AS_NODE;

const parent = new EventEmitter();
parent.postMessage = (message) => process.send?.({ from: 'parent', message });
process.parentPort = parent;

const port = new EventEmitter();
port.postMessage = (message) => process.send?.({ from: 'port', message });
port.start = () => undefined;

process.on('message', (said) => {
  if (said?.to === 'port') {
    port.emit('message', { data: said.message });
  } else if (said?.to === 'parent') {
    parent.emit('message', { data: said.message, ports: [] });
  }
});
// (the script is gone: an engine nobody can talk to is not left running)
process.on('disconnect', () => process.exit(0));

require(path.join(__dirname, '..', 'dist', 'app-engine.js'));
// The one "window": its port is handed over as the main process hands a window's
setImmediate(() => parent.emit('message', { data: { type: 'port' }, ports: [port] }));
