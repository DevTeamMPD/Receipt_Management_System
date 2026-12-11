// jst_lock.js - คิวงาน JST ร่วมทั้งเครื่อง (ล็อกตัวเดียวกับ scripts/jst_queue.ps1: mutex Global\MPD_JST_Queue)
//
// Node เปิด named mutex ของ Windows เองไม่ได้ จึงให้ powershell ลูกเป็นคนถือแทน:
//   ลูกรอ mutex → พิมพ์ LOCKED → ถือไว้จน stdin ปิด → ปล่อย
// ถ้าโปรเซสหลักตาย stdin ปิดเอง ลูกจึงปล่อยล็อก; ถ้าลูกถูก kill Windows ปล่อยให้ (abandoned) — คิวไม่ค้าง
//
// ถ้าถูกเรียกจากงานที่ถือคิวอยู่แล้ว (jst_queue.ps1 หรือโปรเซสแม่ที่ถือล็อก ตั้ง env MPD_JST_QUEUE_HELD=1)
// จะไม่จองซ้ำ — กัน deadlock เช่น run_jst.ps1 (อยู่ในคิว) เรียก node src\jst.js
//
// มีสำเนาไฟล์นี้ในโปรเจกต์อื่นที่ใช้ JST (Receipt/worker, mrp/scripts) — แก้ที่นี่แล้วคัดลอกตามไป
'use strict';
const { spawn } = require('child_process');

const MUTEX = 'Global\\MPD_JST_Queue';
const HELD_ENV = 'MPD_JST_QUEUE_HELD';

function psScript(waitMs) {
  return [
    `$m = New-Object System.Threading.Mutex($false, '${MUTEX}')`,
    '$ok = $false',
    `try { $ok = $m.WaitOne(${Math.max(0, Math.floor(waitMs))}) } catch [System.Threading.AbandonedMutexException] { $ok = $true }`,
    "if (-not $ok) { [Console]::Out.WriteLine('TIMEOUT'); [Console]::Out.Flush(); exit 75 }",
    "[Console]::Out.WriteLine('LOCKED'); [Console]::Out.Flush()",
    '[void][Console]::In.ReadToEnd()',
    'try { $m.ReleaseMutex() } catch { }',
  ].join('\n');
}

/**
 * จองคิว JST. คืน async release() เมื่อได้คิว หรือ null ถ้ารอครบ waitMinutes แล้วยังไม่ได้
 * (waitMinutes = 0 คือแค่ลองดู ไม่ว่างก็คืน null ทันที)
 */
async function acquireJstLock({ name = 'node', waitMinutes = 60, log = console.log } = {}) {
  if (process.platform !== 'win32' || process.env[HELD_ENV] === '1') return async () => {};
  const started = Date.now();
  const child = spawn('powershell.exe',
    ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(psScript(waitMinutes * 60000), 'utf16le').toString('base64')],
    { stdio: ['pipe', 'pipe', 'ignore'], windowsHide: true });
  let announced = false;
  const timer = waitMinutes > 0 ? setTimeout(() => { announced = true; log(`[jst-queue] ${name}: มีงาน JST อื่นรันอยู่ — รอคิว`); }, 2000) : null;
  const result = await new Promise((resolve) => {
    let out = '';
    child.stdout.on('data', (d) => {
      out += d;
      if (out.includes('LOCKED')) resolve('locked');
      else if (out.includes('TIMEOUT')) resolve('timeout');
    });
    child.on('exit', () => resolve(out.includes('LOCKED') ? 'locked' : 'timeout'));
    child.on('error', (e) => { log(`[jst-queue] ${name}: เปิดตัวจองคิวไม่ได้ (${e.message}) — รันต่อโดยไม่เข้าคิว`); resolve('error'); });
  });
  if (timer) clearTimeout(timer);
  if (result === 'error') return async () => {};
  if (result !== 'locked') {
    if (waitMinutes > 0) log(`[jst-queue] ${name}: รอคิวครบ ${waitMinutes} นาทีแล้วยังไม่ว่าง — เลิกรอ`);
    return null;
  }
  if (announced) log(`[jst-queue] ${name}: ได้คิวแล้ว (รอ ${Math.round((Date.now() - started) / 1000)} วินาที)`);
  process.env[HELD_ENV] = '1'; // โปรเซสลูกที่เปิดระหว่างนี้ไม่ต้องจองซ้ำ
  let released = false;
  return async function release() {
    if (released) return;
    released = true;
    delete process.env[HELD_ENV];
    await new Promise((resolve) => {
      if (child.exitCode !== null) return resolve();
      child.once('exit', resolve);
      child.stdin.end();
      setTimeout(resolve, 5000).unref();
    });
  };
}

/** รัน fn ภายในคิว — ไม่ได้คิวภายในเวลา = คืน exit code 75 โดยไม่รัน fn */
async function withJstLock(name, fn, { waitMinutes = 60, log = console.log } = {}) {
  const release = await acquireJstLock({ name, waitMinutes, log });
  if (!release) return 75;
  try { return await fn(); } finally { await release(); }
}

module.exports = { acquireJstLock, withJstLock, HELD_ENV };
