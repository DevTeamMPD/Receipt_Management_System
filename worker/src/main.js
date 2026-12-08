// บอทส่งใบสั่งซื้อเข้า JST — รันต่อเนื่องบนเครื่องออฟฟิศ (Task Scheduler) วนทุก ~60 วินาที:
// heartbeat → เก็บกวาดใบที่ค้าง → หลบงาน JST ตอนเช้า → ล็อกอิน JST → หยิบ 1 ใบ → กรอกหน้า POS → รายงานผล
//   node --env-file=.env src/main.js [--once] [--dry-run] [--headed]
// --dry-run: ดูใบถัดไปในคิวโดยไม่หยิบ กรอกครบทุกช่องแต่ไม่กดยืนยัน แคปหน้าจอไว้ใน logs/ และไม่เขียนอะไรลงฐานข้อมูล
import { execFile } from 'node:child_process';
import { appendFileSync, mkdirSync, readdirSync, statSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { LostClaimError, buildJstOrder, claimNext, createQueue, heartbeat, loadSalesperson, peekNext, recoverStale, release, report, setStep } from './queue.js';
import { JstError, SessionLostError, dismissPopups, enterOrder as realEnterOrder, isLoggedIn, loginJst } from './jstPos.js';

const LOG_DIR = join(import.meta.dirname, '..', 'logs');
const KEEP_DAYS = 30;

// งานดึงรายงาน JST ตอนเช้า (dashboard/automation) ใช้บัญชี JST เดียวกันได้ — ระหว่างที่รัน บอทไม่รับงานใหม่
export async function isMorningJobRunning({ exec = promisify(execFile), task = process.env.JST_MORNING_TASK || 'JST_DailyDownload' } = {}) {
  try {
    const { stdout } = await exec('schtasks', ['/query', '/tn', task, '/fo', 'CSV', '/nh'], { windowsHide: true });
    return /"Running"/i.test(String(stdout));
  } catch { return false; } // ไม่มีงานนี้ในเครื่อง = ไม่ต้องหลบ
}

// ข้อความผิดพลาดที่ไม่ได้มาจากตัวกรอง JST เอง (เช่น Playwright หมดเวลา) อาจมีค่าที่กรอกอยู่ — ไม่ส่งข้อความดิบเข้าฐานข้อมูล
const errorText = (e, step) => (e instanceof JstError ? e.message : `ขัดข้องระหว่างขั้น ${step || 'เริ่มต้น'} (${e?.name || 'Error'}) — บอทจะลองใหม่`);

// ภาพหน้าจอตอนล้ม (มีข้อมูลลูกค้า — อยู่บนเครื่องนี้เท่านั้น ลบเองเมื่อเกิน 30 วัน) ไว้ให้คนตรวจใบที่ "ต้องลงเอง"
async function failShot(page, code) {
  try { await page?.screenshot?.({ path: join(LOG_DIR, `fail-${code}-${Date.now()}.png`), fullPage: true }); } catch { /* ไม่มีภาพก็ไม่เป็นไร */ }
}

// คืนค่า: 'paused' | 'login_failed' | 'idle' | 'done' | 'failed' | 'session_lost'
export async function runOnce({ queue, getPage, enterOrder = realEnterOrder, isMorningJobRunning: paused = isMorningJobRunning, log = console.log, dryRun = false }) {
  if (await paused()) { if (!dryRun) await heartbeat(queue); log('paused: งาน JST ตอนเช้ากำลังรัน'); return 'paused'; }
  // heartbeat หลังล็อกอิน JST ได้เท่านั้น — ล็อกอินไม่ได้ หน้าเว็บต้องขึ้นว่าบอทออฟไลน์
  let page;
  try { page = await getPage(); } catch (e) { log(`JST login failed: ${e?.name || 'Error'} ${String(e?.message || '').slice(0, 120)}`); return 'login_failed'; }
  if (!dryRun) { await heartbeat(queue); await recoverStale(queue); }
  const row = dryRun ? await peekNext(queue) : await claimNext(queue);
  if (!row) { if (dryRun) log('dry-run: ไม่มีใบในคิว'); return 'idle'; }
  const order = buildJstOrder(row, await loadSalesperson(queue));
  log(`${dryRun ? 'dry-run' : 'start'} ${row.code} (${order.skus.length} รายการ ${(order.qtys || []).reduce((a, b) => a + b, 0) || order.skus.length} ชิ้น)`);
  try {
    const res = await enterOrder(page, order, { dryRun, log, shotPath: dryRun ? join(LOG_DIR, `dry-${row.code}.png`) : '', onStep: dryRun ? async () => {} : s => setStep(queue, row, s) });
    if (dryRun) { log(`dry-run ${row.code}: กรอกครบ ยอด ${res.total} (ไม่ได้กดยืนยัน)`); return 'done'; }
    await report(queue, row, { ok: true, orderNo: res.orderNo, total: res.total });
    log(`done ${row.code} → ${res.orderNo || '(ไม่มีเลขออเดอร์)'}`);
    return 'done';
  } catch (e) {
    if (e instanceof LostClaimError) { log(`${row.code}: ${e.message}`); return 'failed'; }
    await failShot(page, row.code);
    log(`fail ${row.code} at ${row.jst_step || '-'}: ${e?.name || 'Error'}${e instanceof JstError ? ` ${e.message}` : ''}`);
    if (e instanceof SessionLostError && !dryRun && row.jst_step !== 'submitting') {
      await release(queue, row, e.message);
      return 'session_lost';
    }
    if (!dryRun) await report(queue, row, { ok: false, manual: e instanceof JstError && e.manual, error: errorText(e, row.jst_step) });
    return 'failed';
  }
}

function logger() {
  mkdirSync(LOG_DIR, { recursive: true });
  const cutoff = Date.now() - KEEP_DAYS * 86_400_000;
  for (const f of readdirSync(LOG_DIR)) {
    const p = join(LOG_DIR, f);
    try { if (statSync(p).isFile() && statSync(p).mtimeMs < cutoff) unlinkSync(p); } catch { /* ข้าม */ }
  }
  return msg => {
    const line = `${new Date().toISOString()} ${msg}`;
    console.log(line);
    try { appendFileSync(join(LOG_DIR, `${line.slice(0, 10)}.log`), `${line}\n`); } catch { /* เขียน log ไม่ได้ไม่ทำให้บอทหยุด */ }
  };
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const dryRun = args.has('--dry-run');
  const log = logger();
  const { chromium } = await import('playwright');
  const queue = await createQueue({ env: process.env });
  const browser = await chromium.launch({ headless: !args.has('--headed') });
  // เบราว์เซอร์ตาย = ออกจากโปรแกรม ให้ Task Scheduler เปิดใหม่ (ไม่ค้างอยู่โดยทำงานไม่ได้)
  browser.on('disconnected', () => { log('browser disconnected — exit for restart'); process.exit(1); });
  let page = null;
  const getPage = async () => {
    if (page && !page.isClosed() && await isLoggedIn(page)) return page;
    if (page && !page.isClosed()) await page.close().catch(() => {});
    page = await browser.newPage({ viewport: { width: 1920, height: 1000 } });
    await loginJst(page, process.env);
    await dismissPopups(page);
    log('JST login ok');
    return page;
  };
  const poll = Number(process.env.JST_POLL_MS) || 60_000;
  log(`worker start${dryRun ? ' (dry-run)' : ''}`);
  const MAX_LOGIN_FAILS = 5;
  let loginFails = 0;
  try {
    for (;;) {
      let r;
      try { r = await runOnce({ queue, getPage, log, dryRun }); } catch (e) { log(`cycle error: ${e?.name || 'Error'} ${e?.code || e?.status || ''}`); r = 'failed'; }
      loginFails = r === 'login_failed' ? loginFails + 1 : 0;
      if (loginFails >= MAX_LOGIN_FAILS) { log(`JST login failed ${MAX_LOGIN_FAILS} times in a row — exit (check JST_USERNAME/JST_PASSWORD)`); process.exitCode = 1; break; }
      if (args.has('--once')) break;
      if (r !== 'done' && r !== 'session_lost') await new Promise(res => setTimeout(res, poll)); // เสร็จหนึ่งใบ/เพิ่งหลุด = ทำต่อทันที
    }
  } finally { browser.removeAllListeners('disconnected'); await browser.close(); }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch(e => { console.error('worker stopped:', e?.message || e); process.exit(1); });
}
