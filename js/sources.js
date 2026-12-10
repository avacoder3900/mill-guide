// sources.js — where position comes from, and (later) what moves the machine.
//
// Every source emits machine coordinates in mm through `onPos({x,y,z})`.
// Implementations:
//   SimulatorSource  — keyboard/button jogging, for trying the app with no hardware
//   SerialDroSource  — LMS / TouchDRO Bluetooth DRO (HC-06, Classic BT serial) via Web Serial
//   BleDroSource     — any BLE device speaking Nordic UART (e.g. a future ESP32 encoder board)
//   GrblController   — GRBL stepper controller via Web Serial: position source AND motion

export class Source {
  constructor() { this.onPos = () => {}; this.onRaw = () => {}; this.onStatus = () => {}; this.connected = false; this.name = 'source'; }
  async disconnect() {}
}

// ------------------------------------------------------------ DRO text parser
// Understands:
//   TouchDRO protocol:  "x12345;y-678;z90;"   (raw scale counts → divided by counts/mm)
//   Plain mm text:      "X:12.345 Y:-6.78 Z:0.9\n"  (or X=…)
export class DroParser {
  constructor(getCal) { this.buf = ''; this.getCal = getCal; this.lastCounts = {}; }
  feed(text, emit) {
    this.buf += text;
    const parts = this.buf.split(/[;\r\n]+/);
    this.buf = parts.pop(); // keep incomplete tail
    const pos = {};
    for (const part of parts) {
      for (const tok of part.trim().split(/[\s,]+/)) {
        const m = /^([xyzwXYZW])\s*([:=])?\s*([-+]?\d+(?:\.\d+)?)$/.exec(tok);
        if (!m) continue;
        const axis = m[1].toLowerCase();
        if (axis === 'w') continue;
        const val = parseFloat(m[3]);
        const cal = this.getCal();
        const sign = cal.invert?.[axis] ? -1 : 1;
        if (m[2] || m[3].includes('.')) pos[axis] = val * sign; // already mm
        else {
          this.lastCounts[axis] = val;
          pos[axis] = (val / (cal[axis] || 1)) * sign;
        }
      }
    }
    if (this.buf.length > 256) this.buf = '';
    if (Object.keys(pos).length) emit(pos);
  }
}

// ------------------------------------------------------------ simulator
export class SimulatorSource extends Source {
  constructor() { super(); this.name = 'Simulator'; this.pos = { x: 0, y: 0, z: 5 }; }
  async connect() { this.connected = true; this.onStatus('Simulator ready — use the on-screen jog pad (or arrow keys / PgUp / PgDn)'); this.onPos({ ...this.pos }); }
  jog(dx, dy, dz) {
    this.pos.x += dx; this.pos.y += dy; this.pos.z += dz;
    this.onPos({ ...this.pos });
  }
  set(p) { Object.assign(this.pos, p); this.onPos({ ...this.pos }); }
  async disconnect() { this.connected = false; }
}

// ------------------------------------------------------------ Web Serial line reader
// Classic-Bluetooth Serial Port Profile — what the HC-06 in the LMS DRO speaks.
const SPP = '00001101-0000-1000-8000-00805f9b34fb';
async function openSerial(baudRate, filters) {
  if (!('serial' in navigator)) {
    throw new Error(/Android/i.test(navigator.userAgent)
      ? 'Web Serial is not available — update Chrome for Android (137 or newer) and open the app over https.'
      : 'Web Serial is not available. Use Chrome or Edge.');
  }
  const opts = { allowedBluetoothServiceClassIds: [SPP] };
  if (filters) opts.filters = filters;
  const port = await navigator.serial.requestPort(opts);
  await port.open({ baudRate });
  return port;
}

async function pumpText(port, onText, isAlive) {
  const decoder = new TextDecoderStream();
  const closed = port.readable.pipeTo(decoder.writable).catch(() => {});
  const reader = decoder.readable.getReader();
  try {
    while (isAlive()) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) onText(value);
    }
  } finally {
    reader.releaseLock();
    await closed;
  }
  return reader;
}

// ------------------------------------------------------------ LMS / TouchDRO Bluetooth DRO
export class SerialDroSource extends Source {
  constructor(getCal) { super(); this.name = 'Bluetooth DRO (serial)'; this.parser = new DroParser(getCal); }
  async connect(baudRate = 9600) {
    this.port = await openSerial(baudRate);
    this.connected = true;
    this.onStatus('DRO port open — waiting for readings…');
    let got = false;
    pumpText(this.port, (t) => {
      this.onRaw(t);
      this.parser.feed(t, (p) => { if (!got) { got = true; this.onStatus('Receiving DRO data'); } this.onPos(p); });
    }, () => this.connected).catch((e) => this.onStatus('DRO read error: ' + e.message));
  }
  async disconnect() {
    this.connected = false;
    try { await this.port?.close(); } catch { /* reader still releasing */ }
  }
}

// ------------------------------------------------------------ BLE Nordic UART (future ESP32 board)
const NUS = '6e400001-b5a3-f393-e0a9-e50e24dcca9e';
const NUS_TX = '6e400003-b5a3-f393-e0a9-e50e24dcca9e'; // device → app (notify)
const NUS_RX = '6e400002-b5a3-f393-e0a9-e50e24dcca9e'; // app → device (write)

export class BleDroSource extends Source {
  constructor(getCal) { super(); this.name = 'BLE DRO (Nordic UART)'; this.parser = new DroParser(getCal); }
  async connect() {
    if (!navigator.bluetooth) throw new Error('Web Bluetooth is not available. Use Chrome or Edge.');
    this.device = await navigator.bluetooth.requestDevice({ filters: [{ services: [NUS] }], optionalServices: [NUS] });
    this.device.addEventListener('gattserverdisconnected', () => { this.connected = false; this.onStatus('BLE device disconnected'); });
    const server = await this.device.gatt.connect();
    const svc = await server.getPrimaryService(NUS);
    this.rx = await svc.getCharacteristic(NUS_RX).catch(() => null);
    const tx = await svc.getCharacteristic(NUS_TX);
    const dec = new TextDecoder();
    tx.addEventListener('characteristicvaluechanged', (ev) => {
      const t = dec.decode(ev.target.value);
      this.onRaw(t);
      this.parser.feed(t, (p) => this.onPos(p));
    });
    await tx.startNotifications();
    this.connected = true;
    this.onStatus(`Connected to ${this.device.name || 'BLE device'}`);
  }
  async send(line) { if (this.rx) await this.rx.writeValue(new TextEncoder().encode(line + '\n')); }
  async disconnect() { this.connected = false; this.device?.gatt?.disconnect(); }
}

// ------------------------------------------------------------ GRBL (stepper automation)
export class GrblController extends Source {
  constructor() { super(); this.name = 'GRBL controller'; this.queue = []; this.state = '?'; this.wco = { x: 0, y: 0, z: 0 }; this.lineBuf = ''; }
  async connect(baudRate = 115200) {
    this.port = await openSerial(baudRate);
    this.writer = this.port.writable.getWriter();
    this.connected = true;
    this.onStatus('GRBL port open');
    pumpText(this.port, (t) => { this.onRaw(t); this._text(t); }, () => this.connected)
      .catch((e) => this.onStatus('GRBL read error: ' + e.message));
    this.poll = setInterval(() => this.realtime('?'), 200);
  }
  _text(t) {
    this.lineBuf += t;
    const lines = this.lineBuf.split(/\r?\n/);
    this.lineBuf = lines.pop();
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      if (line.startsWith('<')) this._status(line);
      else if (line === 'ok' || line.startsWith('error')) {
        const p = this.queue.shift();
        if (p) line === 'ok' ? p.resolve() : p.reject(new Error(`GRBL ${line} on "${p.line}"`));
      } else if (line.startsWith('ALARM')) { this.onStatus('GRBL ' + line + ' — clear with $X after checking the machine'); this._failAll(line); }
      else if (line.startsWith('Grbl')) this.onStatus(line);
    }
  }
  _status(line) {
    const f = line.slice(1, -1).split('|');
    this.state = f[0];
    let mpos = null, wpos = null;
    for (const field of f.slice(1)) {
      const [k, v] = field.split(':');
      const n = v?.split(',').map(Number);
      if (k === 'MPos') mpos = n; else if (k === 'WPos') wpos = n; else if (k === 'WCO') this.wco = { x: n[0], y: n[1], z: n[2] };
    }
    if (!mpos && wpos) mpos = [wpos[0] + this.wco.x, wpos[1] + this.wco.y, wpos[2] + this.wco.z];
    if (mpos) this.onPos({ x: mpos[0], y: mpos[1], z: mpos[2] });
  }
  _failAll(why) { for (const p of this.queue.splice(0)) p.reject(new Error(why)); }
  async realtime(ch) { if (this.connected) await this.writer.write(new TextEncoder().encode(ch)); }
  sendLine(line) {
    return new Promise((resolve, reject) => {
      this.queue.push({ line, resolve, reject });
      this.writer.write(new TextEncoder().encode(line + '\n')).catch(reject);
    });
  }
  jog(dx, dy, dz, feed) { return this.sendLine(`$J=G91 G21 X${dx.toFixed(3)} Y${dy.toFixed(3)} Z${dz.toFixed(3)} F${feed}`); }
  hold() { return this.realtime('!'); }
  resume() { return this.realtime('~'); }
  reset() { this._failAll('reset'); return this.realtime('\x18'); }
  // Run a program line by line (send → wait for ok). Simple and safe; ~fast enough for hobby feeds.
  async run(lines, onLine, shouldStop) {
    for (let i = 0; i < lines.length; i++) {
      if (shouldStop()) throw new Error('stopped');
      const l = lines[i].replace(/\(.*?\)/g, '').trim();
      if (l) await this.sendLine(l);
      onLine(i);
    }
  }
  async disconnect() {
    clearInterval(this.poll);
    this.connected = false;
    try { this.writer?.releaseLock(); await this.port?.close(); } catch { /* ignore */ }
  }
}
