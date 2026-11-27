import fs from 'node:fs';
import path from 'node:path';

const DAY_MS = 24 * 60 * 60 * 1000;
const openDirs = new Set(); // state directories held by this process

/**
 * Durable, append-only record of everything the guard has agreed to sign.
 *
 * A line is written and flushed to disk BEFORE the backend is asked to sign.
 * After a crash or restart the guard therefore still knows which intents were
 * used and how much budget was spent, so a retry cannot become a second trade.
 *
 * The journal also stores the kill switch, which starts ON.
 */
export class Journal {
  constructor(dir) {
    this.dir = dir;
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    this.file = path.join(dir, 'journal.ndjson');
    this.lockFile = path.join(dir, 'journal.lock');
    this.key = fs.realpathSync(dir);
    if (openDirs.has(this.key)) throw new Error(`state directory ${dir} is already in use by a guard in this process; two guards must never share a journal`);
    this.#lock();
    openDirs.add(this.key);
    this.slots = new Map();      // "<intentId>:<slot>" -> record
    this.hashes = new Map();     // intentId -> intent hash
    this.spends = [];            // { chain, input, at } for every reserved BUY swap
    this.nativeSpends = [];      // { chain, amount, at } for every reserved transaction
    this.killSwitch = true;
    this.#load();
    this.fd = fs.openSync(this.file, 'a', 0o600);
  }

  #lock() {
    try {
      fs.writeFileSync(this.lockFile, String(process.pid), { flag: 'wx', mode: 0o600 });
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      const pid = Number(fs.readFileSync(this.lockFile, 'utf8'));
      let alive = false;
      if (Number.isInteger(pid) && pid > 0 && pid !== process.pid) {
        try { process.kill(pid, 0); alive = true; } catch (err) { alive = err.code === 'EPERM'; }
      }
      if (alive) throw new Error(`state directory ${this.dir} is in use by another guard (pid ${pid}); two guards must never share a journal`);
      fs.writeFileSync(this.lockFile, String(process.pid), { mode: 0o600 });
    }
  }

  #load() {
    if (!fs.existsSync(this.file)) return;
    const text = fs.readFileSync(this.file, 'utf8');
    const lines = text.split('\n');
    const endsClean = lines.at(-1) === '';
    if (endsClean) lines.pop();
    lines.forEach((line, i) => {
      let rec;
      try { rec = JSON.parse(line); } catch {
        // A torn final line means the process died mid-write, before anything
        // was signed for it. Damage anywhere else means the file cannot be trusted.
        if (i === lines.length - 1 && !endsClean) return;
        throw new Error(`journal ${this.file} is corrupt at line ${i + 1}; refusing to start`);
      }
      this.#apply(rec);
    });
    // Cut a torn tail off, so it can never end up in the middle of the file.
    if (!endsClean) fs.truncateSync(this.file, Buffer.byteLength(text.slice(0, text.lastIndexOf('\n') + 1)));
  }

  #apply(rec) {
    if (rec.type === 'reserve') {
      this.slots.set(`${rec.intentId}:${rec.slot}`, rec);
      this.hashes.set(rec.intentId, rec.hash);
      if (rec.budget) this.spends.push({ chain: rec.chain, input: BigInt(rec.input), at: rec.at });
      this.nativeSpends.push({ chain: rec.chain, amount: BigInt(rec.native ?? '0'), at: rec.at });
    } else if (rec.type === 'kill') {
      this.killSwitch = rec.on === true;
    }
  }

  #append(rec) {
    fs.writeSync(this.fd, JSON.stringify(rec) + '\n');
    fs.fsyncSync(this.fd);
  }

  hasSlot(intentId, slot) { return this.slots.has(`${intentId}:${slot}`); }
  hashFor(intentId) { return this.hashes.get(intentId); }

  /** Record that a slot is used. Durable before this returns. */
  reserve(rec) {
    const full = { type: 'reserve', ...rec };
    this.#append(full);
    this.#apply(full);
  }

  /** Audit-only lines: outcomes and rejections. They never change guard state. */
  note(rec) { this.#append(rec); }

  setKillSwitch(on, at) {
    const rec = { type: 'kill', on: on === true, at };
    this.#append(rec);
    this.#apply(rec);
  }

  spentLastDay(chain, now) {
    return this.spends.filter((s) => s.chain === chain && s.at > now - DAY_MS).reduce((a, s) => a + s.input, 0n);
  }

  nativeLastDay(chain, now) {
    return this.nativeSpends.filter((s) => s.chain === chain && s.at > now - DAY_MS).reduce((a, s) => a + s.amount, 0n);
  }

  spentLifetime(chain) {
    return this.spends.filter((s) => s.chain === chain).reduce((a, s) => a + s.input, 0n);
  }

  close() {
    if (this.fd === null) return;
    fs.closeSync(this.fd);
    this.fd = null;
    openDirs.delete(this.key);
    try { fs.unlinkSync(this.lockFile); } catch { /* already gone */ }
  }
}
