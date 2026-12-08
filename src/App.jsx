import React, { useCallback, useEffect, useId, useRef, useState } from 'react';
import { ArrowLeft, ArrowRight, Check, CircleHelp, FileText, LogOut, Maximize2, MessageCircle, MessagesSquare, Monitor, Plus, RefreshCw, Search, Send, Settings, Smartphone, TriangleAlert, Trash2, Upload, X } from 'lucide-react';
import { api, ApiError } from './api.js';
import { prepareImage } from './ocrClient.js';
import ImageViewer from './ImageViewer.jsx';
import LineGroups from './LineGroups.jsx';
import OcrSettings from './OcrSettings.jsx';
import { SelectAll, SendBar } from './JstBar.jsx';
import JstSettings from './JstSettings.jsx';
import AreaField from './AreaField.jsx';
import { formatReceived, isJstOpen, jstAddressLine, isPending, isSendable, jstTotalDiffers, monthNames, money, statusLabels, thaiDate } from './data.js';
import { validate, warnings, fieldOrder } from './validation.js';
import { fillSkus, skuKey } from './sku.js';

const emptyItem = () => ({ product: '', size: '', color: '', qty: '', sku: '' });
const LAYOUT_KEY = 'receipt-desk-layout-v1';
const readPhone = () => { try { return localStorage.getItem(LAYOUT_KEY) === 'phone'; } catch { return false; } };
const SAVE_DELAY_MS = 800;
const REFRESH_MS = 60_000;
const REFRESH_QUEUE_MS = 15_000; // มีใบในคิว/บอทกำลังลง JST: รีเฟรชถี่ขึ้นให้เห็นผลเร็ว

// required = ดอกจันสีแดงหน้าชื่อช่อง (เหมือนหน้า POS ของ JST) · multiline = กล่องข้อความหลายบรรทัด
function TextField({ label, value, onChange, locked, error, unsure, className = '', hint, required, multiline, ...rest }) {
  const id = useId();
  const errId = `${id}-e`;
  const Tag = multiline ? 'textarea' : 'input';
  return <div className={`field ${className}`}>
    <label htmlFor={id}>{required && <span className="req" aria-hidden="true">*</span>}{label}{unsure && <span className="unsure"><TriangleAlert size={14} aria-hidden="true" />OCR ไม่แน่ใจ ตรวจกับรูป</span>}</label>
    <Tag id={id} value={value} readOnly={locked} onChange={e => onChange(e.target.value)}
      aria-invalid={error ? 'true' : undefined} aria-describedby={error ? errId : undefined}
      className={unsure && !error ? 'is-unsure' : ''} {...(multiline ? { rows: 3 } : {})} {...rest} />
    {hint && !error && <p className="hint">{hint}</p>}
    {error && <p className="error" id={errId}><TriangleAlert size={14} aria-hidden="true" />{error}</p>}
  </div>;
}

// วันที่แบบไทย: วัน / เดือน (ชื่อเดือน) / ปี พ.ศ. — เก็บเป็น ค.ศ. แบบ YYYY-MM-DD
function ThaiDateField({ label, value, onChange, locked, error, optional }) {
  const id = useId();
  const errId = `${id}-e`;
  const parse = v => { const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(v || ''); return m ? { d: String(Number(m[3])), m: String(Number(m[2])), y: String(Number(m[1]) + 543) } : { d: '', m: '', y: '' }; };
  const [parts, setParts] = useState(() => parse(value));
  function change(next) {
    setParts(next);
    const [d, m, y] = [Number(next.d), Number(next.m), Number(next.y) - 543];
    const t = new Date(Date.UTC(y, m - 1, d));
    const ok = next.d && next.m && /^\d{4}$/.test(next.y) && t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d;
    onChange(ok ? `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}` : '');
  }
  const bad = error ? 'true' : undefined;
  return <div className="field" role="group" aria-labelledby={`${id}-l`} aria-describedby={error ? errId : undefined}>
    <span className="label" id={`${id}-l`}>{label}{optional && <span className="optional">ไม่บังคับ</span>}</span>
    <div className="date-row">
      <input aria-label={`${label} วัน`} inputMode="numeric" maxLength={2} placeholder="วัน" value={parts.d} readOnly={locked} aria-invalid={bad}
        onChange={e => change({ ...parts, d: e.target.value.replace(/\D/g, '') })} />
      <select aria-label={`${label} เดือน`} value={parts.m} disabled={locked} aria-invalid={bad} onChange={e => change({ ...parts, m: e.target.value })}>
        <option value="">เดือน</option>
        {monthNames.map((n, i) => <option key={n} value={i + 1}>{n}</option>)}
      </select>
      <input aria-label={`${label} ปี พ.ศ.`} inputMode="numeric" maxLength={4} placeholder="ปี พ.ศ." value={parts.y} readOnly={locked} aria-invalid={bad}
        onChange={e => change({ ...parts, y: e.target.value.replace(/\D/g, '') })} />
    </div>
    {error && <p className="error" id={errId}><TriangleAlert size={14} aria-hidden="true" />{error}</p>}
  </div>;
}

// สถานะการส่งเข้า JST ของใบที่ยืนยันแล้ว (แสดงเหนือปุ่มด้านล่าง)
function JstPanel({ order, checked, onCheck }) {
  const s = order.status;
  if (s === 'queued') return <div className="jst-panel" role="status"><span className="dot" aria-hidden="true" />รอบอทส่งเข้า JST{order.jstError && <small>ครั้งก่อนไม่สำเร็จ: {order.jstError}</small>}</div>;
  if (s === 'running') return <div className="jst-panel" role="status"><span className="dot" aria-hidden="true" />บอทกำลังลง JST…</div>;
  if (s === 'manual') return <div className="banner bad jst-panel" role="alert"><TriangleAlert size={18} aria-hidden="true" /><div>
    <strong>ต้องลงเองใน JST</strong>{order.jstError && <> — {order.jstError}</>}
    {order.jstUnsure && <label className="jst-check"><input type="checkbox" checked={checked} onChange={e => onCheck(e.target.checked)} />ตรวจใน JST แล้ว ไม่มีบิล {order.code}</label>}
  </div></div>;
  if (s === 'done') return <div className="jst-panel ok" role="status"><Check size={16} aria-hidden="true" />{order.jstOrderNo ? `ลง JST แล้ว · ${order.jstOrderNo}` : 'ลง JST แล้ว'}
    {jstTotalDiffers(order) && <small className="warn-text">ยอดใน JST ฿{money(order.jstTotal)} ต่างจากใบ ฿{money(order.total)}</small>}</div>;
  return null;
}

// "ลงเองแล้ว": ใส่เลขออเดอร์ JST ได้ (ไม่บังคับ)
function JstDoneForm({ onSubmit, busy }) {
  const [no, setNo] = useState('');
  return <form onSubmit={e => { e.preventDefault(); onSubmit(no); }}>
    <p className="modal-desc">ใช้เมื่อคุณลงใบนี้ใน JST เองแล้ว ระบบจะย้ายไปแท็บเสร็จสิ้น</p>
    <div className="field"><label htmlFor="jst-order-no">เลขออเดอร์ JST (ถ้ามี)</label><input id="jst-order-no" maxLength={50} value={no} onChange={e => setNo(e.target.value)} /></div>
    <div className="modal-actions"><button className="btn primary" disabled={busy}><Check size={18} aria-hidden="true" />บันทึก</button></div>
  </form>;
}

function StatusBadge({ status }) {
  const icon = status === 'check' || status === 'rejected' || status === 'manual' ? <TriangleAlert size={14} aria-hidden="true" /> : status === 'confirmed' || status === 'done' ? <Check size={14} aria-hidden="true" /> : <span className="dot" aria-hidden="true" />;
  return <span className={`badge badge-${status}`}>{icon}{statusLabels[status]}</span>;
}

function LoginScreen({ onLoggedIn }) {
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const emailId = useId();
  const passId = useId();
  async function submit(e) {
    e.preventDefault();
    setBusy(true); setError('');
    try { onLoggedIn(await api.login(email, password)); } catch (err) { setError(err.message); setBusy(false); }
  }
  return <div className="login-wrap">
    <form className="login-card" onSubmit={submit} aria-label="เข้าสู่ระบบ">
      <span className="brand-mark" aria-hidden="true"><FileText size={24} /></span>
      <h1>Receipt Desk</h1>
      <p className="login-sub">เข้าสู่ระบบเพื่อตรวจใบสั่งซื้อ</p>
      <div className="field"><label htmlFor={emailId}>อีเมล</label><input id={emailId} type="email" autoComplete="username" required value={email} onChange={e => setEmail(e.target.value)} /></div>
      <div className="field upload-gap"><label htmlFor={passId}>รหัสผ่าน</label><input id={passId} type="password" autoComplete="current-password" required value={password} onChange={e => setPassword(e.target.value)} /></div>
      {error && <div className="banner bad" role="alert"><TriangleAlert size={18} aria-hidden="true" />{error}</div>}
      <button className="btn primary big login-btn" type="submit" disabled={busy}>{busy ? 'กำลังเข้าสู่ระบบ…' : 'เข้าสู่ระบบ'}</button>
    </form>
  </div>;
}

function UploadForm({ branches, defaultBranch, ocr, onDone }) {
  const [file, setFile] = useState(null);
  const [branch, setBranch] = useState(defaultBranch);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const fileId = useId();
  const branchId = useId();
  async function start() {
    setBusy(true); setError('');
    try {
      const image = await prepareImage(file);
      onDone(await api.createOrder(image, branch));
    } catch (e) { setError(e.message || 'อัปโหลดไม่สำเร็จ'); setBusy(false); }
  }
  return <>
    <p className="modal-desc">เลือกรูปถ่ายใบสั่งซื้อ (JPG / PNG) ระบบจะเก็บรูปและอ่านข้อมูลให้ แล้วคุณตรวจและแก้ก่อนยืนยัน</p>
    <div className="field"><label htmlFor={fileId}>รูปใบสั่งซื้อ</label><input id={fileId} type="file" accept="image/*" disabled={busy} onChange={e => { setFile(e.target.files?.[0] || null); setError(''); }} /></div>
    {branches.length
      ? <div className="field upload-gap"><label htmlFor={branchId}>สาขาที่ส่งมา</label><select id={branchId} value={branch} disabled={busy} onChange={e => setBranch(e.target.value)}>{branches.map(b => <option key={b} value={b}>{b}</option>)}</select></div>
      : <div className="banner warn upload-gap"><TriangleAlert size={18} aria-hidden="true" />ยังไม่มีสาขาในระบบ — ให้ผู้ดูแลเพิ่มสาขาที่ปุ่ม "กลุ่ม LINE" ก่อน</div>}
    {ocr.provider === 'none' && <div className="notice">ยังไม่ได้ตั้งค่า OCR ในระบบ — ระบบจะเก็บรูปไว้ แล้วให้คุณกรอกข้อมูลเอง</div>}
    {ocr.provider !== 'none' && !ocr.configured && <div className="banner bad"><TriangleAlert size={18} aria-hidden="true" />ยังไม่ได้ใส่คีย์ของ {ocr.provider} ในเซิร์ฟเวอร์ — ระบบจะเก็บรูปไว้โดยไม่อ่านอัตโนมัติ</div>}
    {ocr.demo && <div className="notice">โหมดสาธิต: ระบบ <strong>ไม่ได้อ่านรูปจริง</strong> จะสร้างข้อมูลสมมติ (ใช้ตอนพัฒนาเท่านั้น)</div>}
    {ocr.configured && !ocr.demo && <div className="notice">รูปจะถูกส่งไปที่ <strong>{ocr.provider}</strong>{ocr.backup && <> (สำรอง: <strong>{ocr.backup}</strong>)</>} เพื่ออ่านข้อมูล ใบสั่งซื้อมีข้อมูลลูกค้า ส่งเฉพาะรูปที่ตั้งใจให้อ่าน</div>}
    {error && <div className="banner bad" role="alert"><TriangleAlert size={18} aria-hidden="true" />{error}</div>}
    <div className="modal-actions"><button className="btn primary" disabled={!file || busy || !branch} aria-busy={busy} onClick={start}>{busy ? 'กำลังอ่านรูป…' : <><Upload size={18} aria-hidden="true" />อัปโหลดและอ่านใบสั่งซื้อ</>}</button></div>
  </>;
}

function RejectForm({ onSubmit }) {
  const [reason, setReason] = useState('');
  const id = useId();
  return <>
    <p className="modal-desc">ใช้เมื่อรูปนี้ไม่ใช่ใบสั่งซื้อ รูปซ้ำ หรือใช้ไม่ได้ (ปฏิเสธแล้วแก้ไขไม่ได้)</p>
    <div className="field"><label htmlFor={id}>เหตุผล</label><input id={id} value={reason} maxLength={300} onChange={e => setReason(e.target.value)} placeholder="เช่น รูปซ้ำกับใบก่อนหน้า" /></div>
    <div className="modal-actions"><button className="btn danger" disabled={!reason.trim()} onClick={() => onSubmit(reason.trim())}>ปฏิเสธใบนี้</button></div>
  </>;
}

export default function App() {
  const [auth, setAuth] = useState({ state: 'loading' });
  const [orders, setOrders] = useState([]);
  const [loaded, setLoaded] = useState(false);
  const [loadError, setLoadError] = useState('');
  const [selectedId, setSelectedId] = useState(null);
  const [tab, setTab] = useState('todo');
  const [query, setQuery] = useState('');
  const [branch, setBranch] = useState('all');
  const [shown, setShown] = useState(() => new Set());
  const [saves, setSaves] = useState({});
  const [toast, setToast] = useState('');
  const [dialog, setDialog] = useState(null);
  const [photoZoom, setPhotoZoom] = useState(false);
  const [photoPick, setPhotoPick] = useState({ id: null, i: 0 }); // รูปที่กำลังดู (ใบที่มีหลายรูป เช่น ใบสั่งซื้อ + ใบเสร็จแยกรูป)
  const [newId, setNewId] = useState(null);
  const [mobileView, setMobileView] = useState('list');
  const [phone, setPhone] = useState(readPhone);
  const [busy, setBusy] = useState(false);
  const [jstBot, setJstBot] = useState(null);
  const [jstChecked, setJstChecked] = useState({}); // ใบ "ไม่แน่ใจ" ที่ติ๊กแล้วว่าตรวจใน JST แล้ว
  const [ticked, setTicked] = useState(() => new Set()); // ใบที่ติ๊กไว้จะส่ง JST เป็นชุด
  const [skippedJst, setSkippedJst] = useState([]); // ผลส่งชุดล่าสุด: ใบที่ถูกข้ามพร้อมเหตุผล
  const dialogRef = useRef(null);
  const lastFocus = useRef(null);
  const formRef = useRef(null);
  const ordersRef = useRef([]);
  const pending = useRef({});
  const timers = useRef({});
  const inflight = useRef({});
  // SKU ที่จำไว้ (สินค้า+ขนาด+สี → SKU) จากเซิร์ฟเวอร์ + ที่เพิ่งพิมพ์ในหน้านี้ · skuCleared = แถวที่คนลบ SKU ออกเอง (ไม่เติมกลับ)
  const skuMemory = useRef({});
  const skuCleared = useRef(new Set());
  const [skuReady, setSkuReady] = useState(false);

  const mutate = useCallback(fn => { ordersRef.current = fn(ordersRef.current); setOrders(ordersRef.current); }, []);
  const setSave = useCallback((id, state, message = '') => setSaves(s => ({ ...s, [id]: { state, message } })), []);

  // ---- เซสชัน
  useEffect(() => {
    api.me().then(d => setAuth({ state: 'in', ...d })).catch(() => setAuth({ state: 'out' }));
  }, []);
  const handleAuthError = useCallback(e => {
    if (e instanceof ApiError && e.status === 401) { setAuth({ state: 'out' }); return true; }
    return false;
  }, []);

  // ---- โหลด/รีเฟรชรายการ (ไม่ทับใบที่มีการแก้ไขที่ยังไม่บันทึก)
  const refresh = useCallback(async () => {
    try {
      const { orders: fresh, skus = {}, jstBot: bot = null } = await api.orders();
      setJstBot(bot);
      const unsaved = Object.values(pending.current).some(Boolean) || Object.keys(inflight.current).length > 0;
      skuMemory.current = unsaved ? { ...skus, ...skuMemory.current } : skus; // ที่เพิ่งพิมพ์และยังไม่ถึงเซิร์ฟเวอร์ต้องไม่หาย
      setSkuReady(true);
      const local = new Map(ordersRef.current.map(o => [o.id, o]));
      mutate(() => fresh.map(o => {
        const l = local.get(o.id);
        const dirty = pending.current[o.id] || inflight.current[o.id];
        if (l && dirty) return { ...o, ...l, imageUrl: o.imageUrl || l.imageUrl, imageUrls: o.imageUrls?.length ? o.imageUrls : l.imageUrls };
        // คงเครื่องหมาย "ระบบเติม SKU ให้" ไว้หลังรีเฟรช (เซิร์ฟเวอร์ไม่ได้เก็บเครื่องหมายนี้)
        return l?.items.some(it => it.skuAuto) ? { ...o, items: o.items.map((it, i) => (l.items[i]?.skuAuto && l.items[i].sku === it.sku ? { ...it, skuAuto: true } : it)) } : o;
      }));
      setLoadError(''); setLoaded(true);
    } catch (e) { if (!handleAuthError(e)) { setLoadError(e.message); setLoaded(true); } }
  }, [mutate, handleAuthError]);
  const queueActive = orders.some(o => o.status === 'queued' || o.status === 'running');
  useEffect(() => {
    if (auth.state !== 'in') return undefined;
    refresh();
    const onFocus = () => { if (document.visibilityState === 'visible') refresh(); };
    document.addEventListener('visibilitychange', onFocus);
    return () => document.removeEventListener('visibilitychange', onFocus);
  }, [auth.state, refresh]);
  useEffect(() => {
    if (auth.state !== 'in') return undefined;
    const t = setInterval(refresh, queueActive ? REFRESH_QUEUE_MS : REFRESH_MS);
    return () => clearInterval(t);
  }, [auth.state, refresh, queueActive]);

  useEffect(() => { setTicked(new Set()); setSkippedJst([]); }, [tab]);
  useEffect(() => { if (!toast) return undefined; const t = setTimeout(() => setToast(''), 5000); return () => clearTimeout(t); }, [toast]);
  useEffect(() => {
    if (!dialog) return undefined;
    lastFocus.current = document.activeElement;
    dialogRef.current?.showModal();
    return () => lastFocus.current?.focus();
  }, [dialog]);

  // ---- บันทึกอัตโนมัติ: รวมการแก้ไข หน่วง 0.8 วินาที ส่งทีละคำขอต่อใบ
  const flush = useCallback(id => {
    clearTimeout(timers.current[id]);
    const run = async () => {
      while (pending.current[id]) {
        const p = pending.current[id];
        pending.current[id] = null;
        const order = ordersRef.current.find(o => o.id === id);
        if (!order) return;
        setSave(id, 'saving');
        try {
          const r = await api.save(id, order.version, p.fields, p.items);
          mutate(os => os.map(o => (o.id === id ? { ...o, version: r.version } : o)));
          setSave(id, pending.current[id] ? 'dirty' : 'saved');
        } catch (e) {
          if (handleAuthError(e)) return;
          // การเติม SKU อัตโนมัติชนกับการแก้ของคนอื่น: ไม่ใช่สิ่งที่ผู้ใช้พิมพ์ → ทิ้งเงียบ ๆ แล้วโหลดข้อมูลล่าสุด
          if (e.code === 'conflict' && p.auto && !pending.current[id]) { setSave(id, 'saved'); setTimeout(refresh, 0); return; }
          if (e.code === 'conflict' || e.code === 'locked') { pending.current[id] = null; setSave(id, 'conflict', e.message); return; }
          pending.current[id] = { fields: { ...p.fields, ...(pending.current[id]?.fields || {}) }, items: pending.current[id]?.items || p.items, auto: p.auto && (pending.current[id]?.auto ?? true) };
          setSave(id, 'error', e.message);
          return;
        }
      }
    };
    inflight.current[id] = (inflight.current[id] || Promise.resolve()).then(run).finally(() => { if (!pending.current[id]) delete inflight.current[id]; });
    return inflight.current[id];
  }, [mutate, setSave, handleAuthError, refresh]);

  // auto = การแก้ที่ระบบทำเอง (เติม SKU ที่จำไว้) ไม่ใช่สิ่งที่ผู้ใช้พิมพ์
  function update(id, key, value, auto = false) {
    const order = ordersRef.current.find(o => o.id === id);
    if (!order || !isPending(order.status)) return;
    mutate(os => os.map(o => (o.id === id ? { ...o, [key]: value } : o)));
    const p = pending.current[id] || { fields: {}, items: null, auto: true };
    p.auto = p.auto && auto;
    if (key === 'items') p.items = value; else p.fields[key] = value;
    pending.current[id] = p;
    setSave(id, 'dirty');
    clearTimeout(timers.current[id]);
    timers.current[id] = setTimeout(() => flush(id), SAVE_DELAY_MS);
  }

  const filtered = orders.filter(o => (branch === 'all' || o.branch === branch)
    && (tab === 'todo' ? isPending(o.status) : tab === 'jst' ? isJstOpen(o.status) : o.status === 'done' || o.status === 'rejected')
    && `${o.code} ${o.billNumber} ${o.customerName} ${o.phone} ${o.sender} ${o.branch}`.toLowerCase().includes(query.trim().toLowerCase()));
  // แท็บรอลง JST: ใบที่ "ต้องลงเอง" ขึ้นก่อน (ลำดับเดิมคงไว้)
  const visible = tab === 'jst' ? [...filtered.filter(o => o.status === 'manual'), ...filtered.filter(o => o.status !== 'manual')] : filtered;
  const current = visible.find(o => o.id === selectedId) || visible[0] || null;
  // ส่งเป็นชุด: นับเฉพาะใบที่ยังส่งได้และมองเห็นอยู่ (ใบที่เปลี่ยนสถานะหลังรีเฟรช/ถูกกรองออก ไม่ถูกส่ง)
  const sendable = tab === 'jst' ? visible.filter(isSendable) : [];
  const tickedNow = sendable.filter(o => ticked.has(o.id));
  // เปิดใบที่ยังรอตรวจ: รายการที่ยังไม่มี SKU และเคยกรอก SKU ให้ชุด สินค้า+ขนาด+สี นี้แล้ว → เติมให้ (บันทึกอัตโนมัติเหมือนการแก้ปกติ)
  const currentId = current?.id;
  useEffect(() => {
    const o = ordersRef.current.find(x => x.id === currentId);
    if (!o || !skuReady || !isPending(o.status)) return;
    const r = fillSkus(o.items, skuMemory.current, it => skuCleared.current.has(`${o.id}|${skuKey(it)}`));
    if (r.filled) update(o.id, 'items', r.items.map((it, i) => (it === o.items[i] ? it : { ...it, skuAuto: true })), true);
  }, [currentId, skuReady]); // eslint-disable-line react-hooks/exhaustive-deps
  const errors = current ? validate(current) : {};
  const showErrors = current ? shown.has(current.id) : false;
  const locked = !!current && !isPending(current.status);
  const save = (current && saves[current.id]) || { state: 'saved' };
  const branches = auth.branches || [];
  const counts = { todo: orders.filter(o => isPending(o.status)).length, jst: orders.filter(o => isJstOpen(o.status)).length, closed: orders.filter(o => o.status === 'done' || o.status === 'rejected').length };

  function select(id) { setSelectedId(id); setMobileView('detail'); }
  function toggleLayout() {
    const next = !phone;
    setPhone(next); setMobileView('list');
    try { localStorage.setItem(LAYOUT_KEY, next ? 'phone' : 'desktop'); } catch { /* ใช้ได้ต่อโดยไม่จำค่า */ }
  }
  async function logout() {
    try { await api.logout(); } catch { /* ออกจากระบบฝั่งหน้าเว็บอยู่ดี */ }
    pending.current = {}; ordersRef.current = []; setOrders([]); setLoaded(false); setSelectedId(null); setAuth({ state: 'out' });
  }
  function focusFirstError() {
    setTimeout(() => formRef.current?.querySelector('[aria-invalid="true"]')?.focus(), 30);
  }

  // ทำรายการสถานะ (ยืนยัน / ปฏิเสธ / ย้อนกลับ / ลง JST แล้ว) — บันทึกที่ค้างอยู่ให้เสร็จก่อนเสมอ
  async function act(action, extra) {
    const o = current;
    if (!o || busy) return;
    setBusy(true);
    try {
      if (pending.current[o.id] || inflight.current[o.id]) { await flush(o.id); }
      if (saves[o.id]?.state === 'conflict' || pending.current[o.id]) { setToast('บันทึกการแก้ไขล่าสุดไม่สำเร็จ ตรวจข้อความด้านล่างก่อน'); return; }
      const fresh = ordersRef.current.find(x => x.id === o.id);
      const r = await api.act(o.id, action, fresh.version, extra);
      const idx = visible.findIndex(v => v.id === o.id);
      const nextPending = visible.slice(idx + 1).find(v => v.id !== o.id && isPending(v.status)) || visible.slice(0, idx).reverse().find(v => isPending(v.status));
      mutate(os => os.map(x => (x.id === o.id ? { ...x, ...r.order } : x)));
      setDialog(null);
      const msg = { confirm: `${o.code} ยืนยันแล้ว — รอลงใน JST`, reject: `${o.code} ปฏิเสธแล้ว`, reopen: `${o.code} ย้อนกลับมาแก้ไขได้แล้ว`, 'jst-done': `${o.code} ทำเครื่องหมายว่าลง JST แล้ว`, 'jst-cancel': `${o.code} ยกเลิกการส่งแล้ว — กลับไปรอส่ง JST` }[action];
      if ((action === 'confirm' || action === 'reject') && nextPending) { setSelectedId(nextPending.id); setToast(`${msg} · เปิดใบถัดไปให้แล้ว`); } else setToast(msg);
    } catch (e) {
      if (handleAuthError(e)) return;
      setDialog(null);
      if (e.fields) { setShown(s => new Set(s).add(o.id)); focusFirstError(); setToast(e.message); } else { setToast(e.message); if (e.code === 'conflict') { setSave(o.id, 'conflict', e.message); } }
    } finally { setBusy(false); }
  }
  // ส่งใบนี้ใบเดียวเข้าคิว JST (checked = ติ๊กแล้วว่าตรวจใน JST ว่ายังไม่มีบิล สำหรับใบที่ไม่แน่ใจ)
  async function sendOne() {
    const o = current;
    if (!o || busy) return;
    setBusy(true);
    try {
      const r = await api.sendJst([{ id: o.id, version: o.version }], !!jstChecked[o.id]);
      const s = r.sent[0];
      if (s) {
        mutate(os => os.map(x => (x.id === o.id ? { ...x, status: 'queued', jstStatus: 'queued', version: s.version, jstError: '', jstStep: '', jstUnsure: false, jstOrderNo: '', jstTotal: '' } : x)));
        setJstChecked(c => ({ ...c, [o.id]: false }));
        setToast(`ส่ง ${o.code} เข้าคิว JST แล้ว`);
      } else {
        setToast(`ส่ง ${o.code} ไม่ได้: ${r.skipped[0]?.reason || 'ลองโหลดใหม่'}`);
        await refresh();
      }
    } catch (e) {
      if (!handleAuthError(e)) setToast(e.message);
    } finally { setBusy(false); }
  }
  // ส่งใบที่ติ๊กไว้เข้าคิว JST — ใบที่ส่งไม่ได้ถูกข้ามพร้อมเหตุผล ใบอื่นยังส่งได้
  async function sendTicked() {
    const list = dialog?.orders || [];
    if (!list.length || busy) return;
    setBusy(true);
    try {
      const r = await api.sendJst(list.map(o => ({ id: o.id, version: o.version })));
      const sent = new Map(r.sent.map(s => [s.id, s]));
      mutate(os => os.map(x => (sent.has(x.id) ? { ...x, status: 'queued', jstStatus: 'queued', version: sent.get(x.id).version, jstError: '', jstStep: '', jstUnsure: false } : x)));
      setTicked(new Set());
      setSkippedJst(r.skipped);
      setDialog(null);
      setToast(r.skipped.length ? `ส่งแล้ว ${r.sent.length} ใบ · ข้าม ${r.skipped.length} ใบ` : `ส่งแล้ว ${r.sent.length} ใบ`);
      if (r.skipped.length) await refresh();
    } catch (e) {
      if (handleAuthError(e)) return;
      setDialog(null);
      setToast(e.message);
    } finally { setBusy(false); }
  }
  function toggleTick(id, on) { setTicked(t => { const n = new Set(t); if (on) n.add(id); else n.delete(id); return n; }); }
  function requestConfirm() {
    if (!current || locked) return;
    if (Object.keys(errors).length) { setShown(s => new Set(s).add(current.id)); focusFirstError(); return; }
    setDialog({ type: 'confirm' });
  }
  async function reload() {
    if (current) { pending.current[current.id] = null; delete inflight.current[current.id]; setSave(current.id, 'saved'); }
    await refresh();
  }
  function onUploaded({ order, ocrError }) {
    mutate(os => [order, ...os]);
    setNewId(order.id); setSelectedId(order.id); setQuery(''); setBranch('all'); setTab('todo'); setMobileView('detail'); setDialog(null);
    setToast(ocrError ? `เก็บรูปแล้ว แต่อ่านอัตโนมัติไม่สำเร็จ: ${ocrError} — กรอกข้อมูลจากรูปเอง`
      : order.ocrStatus === 'skipped' ? 'เก็บรูปแล้ว — กรอกข้อมูลจากรูปได้เลย'
        : `อ่านใบสั่งซื้อแล้ว ตรวจช่องสีเหลืองก่อนยืนยัน${order.duplicateOf ? ` · อาจซ้ำกับ ${order.duplicateOf}` : ''}`);
  }
  // อ่านรูปใหม่ให้ใบที่ OCR ล้มเหลว — บันทึกที่ค้างอยู่ให้เสร็จก่อน เซิร์ฟเวอร์เติมเฉพาะช่องที่ยังว่าง
  async function retryOcr() {
    const o = current;
    if (!o || busy) return;
    setBusy(true);
    try {
      if (pending.current[o.id] || inflight.current[o.id]) { await flush(o.id); }
      if (saves[o.id]?.state === 'conflict' || pending.current[o.id]) { setToast('บันทึกการแก้ไขล่าสุดไม่สำเร็จ ตรวจข้อความด้านล่างก่อน'); return; }
      const fresh = ordersRef.current.find(x => x.id === o.id);
      const r = await api.retryOcr(o.id, fresh.version);
      mutate(os => os.map(x => (x.id === o.id ? { ...x, ...r.order, imageUrl: r.order.imageUrl || x.imageUrl, imageUrls: r.order.imageUrls?.length ? r.order.imageUrls : x.imageUrls } : x)));
      setToast(r.ocrError ? `ยังอ่านไม่สำเร็จ: ${r.ocrError}` : `อ่านรูป ${o.code} แล้ว ตรวจช่องสีเหลืองก่อนยืนยัน${r.order.duplicateOf ? ` · อาจซ้ำกับ ${r.order.duplicateOf}` : ''}`);
    } catch (e) {
      if (handleAuthError(e)) return;
      setToast(e.message);
      if (e.code === 'conflict') setSave(o.id, 'conflict', e.message);
    } finally { setBusy(false); }
  }
  // ลบใบที่ดึงมาผิด (เฉพาะใบที่ยังรอตรวจ) — ให้ API/ฐานข้อมูลเป็นผู้ตัดสิน แล้วค่อยเอาออกจากรายการ
  async function removeOrder() {
    const id = dialog?.id;
    const o = ordersRef.current.find(x => x.id === id);
    if (!o || busy) return;
    setBusy(true);
    try {
      pending.current[o.id] = null; delete inflight.current[o.id];
      await api.remove(o.id, o.version);
      const idx = visible.findIndex(v => v.id === o.id);
      const next = visible.slice(idx + 1).find(v => v.id !== o.id) || visible.slice(0, idx).reverse()[0] || null;
      mutate(os => os.filter(x => x.id !== o.id));
      setDialog(null);
      if (selectedId === o.id || !selectedId) setSelectedId(next ? next.id : null);
      setToast(`ลบ ${o.code} แล้ว`);
    } catch (e) {
      if (handleAuthError(e)) return;
      setDialog(null);
      setToast(e.message);
      if (e.code === 'conflict' || e.code === 'locked' || e.status === 404) await refresh();
    } finally { setBusy(false); }
  }
  const setItem = (i, key, value) => update(current.id, 'items', current.items.map((it, j) => {
    if (j !== i) return it;
    const next = { ...it, [key]: value };
    const mem = skuMemory.current;
    if (key === 'sku') {
      // พิมพ์ SKU เอง = สอนระบบ (ใบอื่นที่เปิดต่อจากนี้ได้ใช้ทันที) · ลบออก = ไม่ต้องเติมกลับให้แถวนี้
      next.skuAuto = false;
      const k = skuKey(next);
      if (k && value.trim()) { mem[k] = value.trim(); skuCleared.current.delete(`${current.id}|${k}`); } else if (k) skuCleared.current.add(`${current.id}|${k}`);
    } else if (key === 'qty') {
      // จำนวนไม่เกี่ยวกับ SKU
    } else if (!it.sku || it.skuAuto) {
      // แก้สินค้า/ขนาด/สี: SKU ที่ระบบเติมให้ (หรือยังว่าง) เปลี่ยนตามชุดใหม่ · SKU ที่คนพิมพ์เองไม่แตะ
      next.sku = mem[skuKey(next)] || '';
      next.skuAuto = !!next.sku;
    }
    return next;
  }));
  const autoSkus = current && !locked ? current.items.filter(it => it.skuAuto && it.sku).length : 0;
  const noSku = current ? current.items.filter(it => !it.sku).length : 0;
  const err = k => (showErrors ? errors[k] : undefined);
  const unsure = k => !!current?.uncertain?.includes(k) && !locked;
  const warn = current ? warnings(current) : [];
  const photos = current ? (current.imageUrls?.length ? current.imageUrls : [current.imageUrl].filter(Boolean)) : [];
  const photoIdx = photoPick.id === current?.id && photoPick.i < photos.length ? photoPick.i : 0;
  const photoSrc = photos[photoIdx] || current?.imageUrl || '';
  const errorCount = Object.keys(errors).length;

  if (auth.state === 'loading') return <div className="boot" role="status">กำลังโหลด…</div>;
  if (auth.state === 'out') return <LoginScreen onLoggedIn={d => { setAuth({ state: 'in', ...d }); }} />;

  const tabs = [{ key: 'todo', label: 'รอตรวจ', count: counts.todo }, { key: 'jst', label: 'รอลง JST', count: counts.jst }, { key: 'closed', label: 'เสร็จสิ้น', count: counts.closed }];

  return <div className={`app view-${mobileView}${phone ? ' phone-mode' : ''}`}>
    <div className="frame">
      <header className="topbar">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true"><FileText size={22} /></span>
          <div><strong>Receipt Desk</strong><span>ตรวจใบสั่งซื้อจาก LINE แล้วส่งต่อเข้า JST</span></div>
        </div>
        <div className="top-actions">
          <button className="btn ghost layout-toggle" aria-label="มุมมองมือถือ" aria-pressed={phone} onClick={toggleLayout} title={phone ? 'กดเพื่อกลับเป็นแบบเดสก์ท็อป' : 'กดเพื่อดูแบบมือถือ'}>{phone ? <Monitor size={18} aria-hidden="true" /> : <Smartphone size={18} aria-hidden="true" />}<span className="lbl">{phone ? 'เดสก์ท็อป' : 'มือถือ'}</span></button>
          <button className="btn ghost line-btn" aria-label="กลุ่ม LINE" title="กลุ่ม LINE ที่บอทอยู่" onClick={() => setDialog({ type: 'line' })}><MessagesSquare size={18} aria-hidden="true" /><span className="lbl-long">กลุ่ม LINE</span></button>
          <button className="btn ghost" onClick={() => setDialog({ type: 'help' })}><CircleHelp size={18} aria-hidden="true" />วิธีใช้</button>
          <button className="btn primary" aria-label="อัปโหลดใบสั่งซื้อ" onClick={() => setDialog({ type: 'upload' })}><Upload size={18} aria-hidden="true" /><span className="lbl-long">อัปโหลดใบสั่งซื้อ</span><span className="lbl-short">อัปโหลด</span></button>
          {auth.user.role === 'admin' && <button className="icon-btn" aria-label="ตั้งค่า" title="ตั้งค่าตัวอ่าน OCR และการส่งเข้า JST" onClick={() => setDialog({ type: 'settings' })}><Settings size={20} /></button>}
          <span className="user-name" title={auth.user.email}>{auth.user.name}</span>
          <button className="icon-btn" aria-label="ออกจากระบบ" title="ออกจากระบบ" onClick={logout}><LogOut size={20} /></button>
        </div>
      </header>

      <div className="workspace">
        <aside className="list-pane" aria-label="รายการใบสั่งซื้อ">
          <div className="tabs" role="tablist" aria-label="กรองตามสถานะ">
            {tabs.map(t => <button key={t.key} role="tab" aria-selected={tab === t.key} className={tab === t.key ? 'tab selected' : 'tab'} onClick={() => setTab(t.key)}>{t.label}<span>{t.count}</span></button>)}
          </div>
          <div className="filters">
            <label className="search"><Search size={18} aria-hidden="true" /><input aria-label="ค้นหาใบสั่งซื้อ" placeholder="ค้นหาชื่อลูกค้า เบอร์ หรือเลขที่บิล" value={query} onChange={e => setQuery(e.target.value)} />
              {query && <button className="icon-btn" aria-label="ล้างคำค้น" onClick={() => setQuery('')}><X size={16} /></button>}</label>
            <div className="filter-row">
              <select aria-label="กรองสาขา" value={branch} onChange={e => setBranch(e.target.value)}>
                <option value="all">ทุกสาขา</option>
                {branches.map(b => <option key={b} value={b}>{b}</option>)}
              </select>
              <button className="icon-btn" aria-label="รีเฟรชรายการ" title="รีเฟรชรายการ" onClick={refresh}><RefreshCw size={18} /></button>
            </div>
          </div>
          {jstBot && !jstBot.online && orders.some(o => o.status === 'queued') && <div className="banner warn list-banner"><TriangleAlert size={18} aria-hidden="true" />บอท JST ออฟไลน์ — ใบที่ส่งจะรอในคิวจนกว่าเครื่องออฟฟิศจะเปิด</div>}
          {loadError && <div className="banner bad list-banner" role="alert"><TriangleAlert size={18} aria-hidden="true" />{loadError}</div>}
          {!loaded && !loadError && <p className="list-foot" role="status">กำลังโหลดรายการ…</p>}
          {skippedJst.length > 0 && <div className="banner warn list-banner jst-skipped"><TriangleAlert size={18} aria-hidden="true" /><div>
            <strong>ส่งไม่ได้ {skippedJst.length} ใบ</strong>
            <ul>{skippedJst.map(s => <li key={s.id}>{s.code || 'ใบที่ไม่พบ'}: {s.reason}</li>)}</ul>
          </div><button className="icon-btn" aria-label="ปิดรายการที่ส่งไม่ได้" onClick={() => setSkippedJst([])}><X size={16} /></button></div>}
          {tab === 'jst' && <SelectAll count={sendable.length} selectedCount={tickedNow.length} onToggle={on => setTicked(on ? new Set(sendable.map(o => o.id)) : new Set())} />}
          <ul className="order-list">
            {visible.map(o => {
              const bad = warnings(o).length > 0 || !!o.duplicateOf;
              const canTick = tab === 'jst' && isSendable(o);
              return <li key={o.id} className={`order-row${canTick ? ' has-tick' : ''}`}>{canTick && <input type="checkbox" className="oi-tick" aria-label={`เลือก ${o.code}`} checked={ticked.has(o.id)} onChange={e => toggleTick(o.id, e.target.checked)} />}<button className={`order-item${o.id === current?.id ? ' active' : ''}${o.id === newId ? ' is-new' : ''}`} aria-current={o.id === current?.id ? 'true' : undefined} onClick={() => select(o.id)}>
                <span className="oi-top"><strong>{o.customerName || 'ยังไม่มีชื่อลูกค้า'}</strong><span className="oi-amount">{o.total ? `฿${money(o.total)}` : '—'}</span></span>
                <span className="oi-meta">{o.code} · {o.billNumber || 'ยังไม่มีเลขที่บิล'}</span>
                <span className="oi-meta">Sales · {o.branch} · {formatReceived(o.receivedAt)}</span>
                <span className="oi-bottom"><StatusBadge status={o.status} />{bad && isPending(o.status) && <span className="mini-warn"><TriangleAlert size={14} aria-hidden="true" />{o.duplicateOf ? 'อาจซ้ำ' : 'ยอดไม่ตรง'}</span>}{jstTotalDiffers(o) && <span className="mini-warn"><TriangleAlert size={14} aria-hidden="true" />ยอด JST ไม่ตรง</span>}{o.id === newId && <span className="new-tag">ใหม่</span>}</span>
              </button>{isPending(o.status) && <button className="icon-btn danger oi-delete" aria-label={`ลบ ${o.code}`} title="ลบใบนี้ (กรณีดึงมาผิด)" disabled={busy} onClick={() => setDialog({ type: 'delete', id: o.id })}><Trash2 size={16} aria-hidden="true" /></button>}</li>;
            })}
          </ul>
          {loaded && !visible.length && (orders.length === 0
            ? <div className="empty"><FileText size={28} aria-hidden="true" /><h3>ยังไม่มีใบสั่งซื้อ</h3><p>กด "อัปโหลดใบสั่งซื้อ" เพื่อเริ่ม</p></div>
            : <div className="empty"><Search size={28} aria-hidden="true" /><h3>ไม่พบใบสั่งซื้อในมุมมองนี้</h3><p>ลองเปลี่ยนแท็บ คำค้น หรือสาขา</p><button className="btn outline" onClick={() => { setQuery(''); setBranch('all'); }}>ล้างตัวกรอง</button></div>)}
          <p className="list-foot">แสดง {visible.length} จาก {orders.length} รายการ</p>
          {tab === 'jst' && <SendBar count={tickedNow.length} busy={busy} onSend={() => setDialog({ type: 'jstsend', orders: tickedNow })} />}
        </aside>

        <section className="detail-pane" aria-label="รายละเอียดใบสั่งซื้อ">
          {!current ? <div className="empty big"><FileText size={36} aria-hidden="true" /><h2>เลือกใบสั่งซื้อจากรายการด้านซ้าย</h2><p>{loaded ? 'ยังไม่มีรายการในมุมมองนี้' : 'กำลังโหลด…'}</p></div> : <>
            <div className="detail-head">
              <button className="btn ghost back" onClick={() => setMobileView('list')}><ArrowLeft size={18} aria-hidden="true" />กลับไปรายการ</button>
              <div className="dh-title">
                <h1>ใบสั่งซื้อ <span className="nowrap">{current.billNumber || current.code}</span></h1>
                <p><span>{current.code}</span><span><MessageCircle size={14} aria-hidden="true" /> Sales {current.branch}</span><span>{current.source === 'line' ? `ส่งทาง LINE โดย ${current.sender}` : `ผู้อัปโหลด ${current.sender}`}</span><span>{formatReceived(current.receivedAt)} น.</span>
                  <span className={current.confidence != null && current.confidence < 80 ? 'ocr low' : 'ocr'}>{current.confidence == null ? 'ไม่ได้ใช้ OCR' : `OCR ${current.confidence}% (${current.ocrProvider === 'mock' ? 'สาธิต' : 'ประเมินจากกฎตรวจ'})`}</span></p>
              </div>
              <StatusBadge status={current.status} />
              <button className="btn outline dh-next" onClick={() => { const n = visible[visible.indexOf(current) + 1]; if (n) setSelectedId(n.id); }} disabled={visible.indexOf(current) >= visible.length - 1}>ใบถัดไป<ArrowRight size={18} aria-hidden="true" /></button>
            </div>

            <div className="detail-scroll">
              <div className={`detail-grid${photoZoom && current.imageUrl ? ' photo-zoomed' : ''}`}>
                <div className="photo-card">
                  {photos.length > 1 && <div className="photo-tabs" role="group" aria-label="รูปของใบนี้">
                    {photos.map((_, i) => <button key={i} type="button" className={`btn outline${i === photoIdx ? ' is-on' : ''}`} aria-pressed={i === photoIdx} onClick={() => setPhotoPick({ id: current.id, i })}>รูปที่ {i + 1}</button>)}
                  </div>}
                  {current.imageUrl && photoZoom
                    ? <div className="photo-inline">
                      <button type="button" className="btn outline photo-inline-close" onClick={() => setPhotoZoom(false)}><X size={18} aria-hidden="true" />ย่อรูปกลับ</button>
                      <ImageViewer key={`${current.id}-${photoIdx}`} src={photoSrc} alt={`ภาพใบสั่งซื้อ ${current.code} รูปที่ ${photoIdx + 1}`} />
                    </div>
                    : current.imageUrl
                    ? <button className="photo" aria-label={`ขยายรูปใบสั่งซื้อ ${current.code}`} onClick={() => setPhotoZoom(true)}>
                      <img src={photoSrc} alt={`รูปใบสั่งซื้อ ${current.code}${photos.length > 1 ? ` รูปที่ ${photoIdx + 1}` : ''}`} onError={() => refresh()} />
                      <span className="zoom"><Maximize2 size={16} aria-hidden="true" />คลิกเพื่อซูมข้างฟอร์ม</span>
                    </button>
                    : <div className="photo no-photo"><FileText size={28} aria-hidden="true" />ไม่มีรูป</div>}
                  <p className="photo-note">รูปต้นฉบับที่อัปโหลด (ย่อขนาดและลบข้อมูล EXIF แล้ว)</p>
                  <button className="btn outline" disabled={!current.ocrRaw} onClick={() => setDialog({ type: 'ocr' })}><FileText size={18} aria-hidden="true" />ดูข้อความ OCR ดิบ</button>
                </div>

                <form className="form" ref={formRef} onSubmit={e => e.preventDefault()} aria-label={`ข้อมูลใบสั่งซื้อ ${current.code}`}>
                  {current.status === 'confirmed' && <div className="banner info"><Check size={18} aria-hidden="true" />ยืนยันข้อมูลแล้ว — รอลงใน JST (ยังไม่ได้เชื่อมบอท: ลงใน JST เอง แล้วกด "ทำเครื่องหมายว่าลง JST แล้ว")</div>}
                  {current.status === 'done' && <div className="banner info"><Check size={18} aria-hidden="true" />ทำเครื่องหมายว่าลงใน JST แล้ว</div>}
                  {current.status === 'rejected' && <div className="banner bad"><TriangleAlert size={18} aria-hidden="true" />ปฏิเสธใบนี้แล้ว: {current.rejectReason}</div>}
                  {(current.ocrStatus === 'failed' || current.ocrStatus === 'skipped') && isPending(current.status) && (
                    <div className="banner warn">
                      <TriangleAlert size={18} aria-hidden="true" />
                      <div className="banner-body">
                        <strong>{current.ocrStatus === 'failed' ? 'อ่านรูปอัตโนมัติไม่สำเร็จ' : 'ใบนี้ไม่ได้ผ่าน OCR'}</strong><br />
                        {auth.ocr?.configured ? 'กดอ่านรูปใหม่ หรือกรอกข้อมูลจากรูปด้วยตนเอง (อ่านใหม่จะเติมเฉพาะช่องที่ยังว่าง)' : 'กรอกข้อมูลจากรูปด้วยตนเอง'}
                        {auth.ocr?.configured && <button type="button" className="btn outline retry-ocr" disabled={busy} onClick={retryOcr}><RefreshCw size={16} aria-hidden="true" />{busy ? 'กำลังอ่านรูป…' : 'อ่านรูปใหม่'}</button>}
                      </div>
                    </div>
                  )}
                  {current.ocrProvider === 'mock' && <div className="banner warn"><TriangleAlert size={18} aria-hidden="true" /><div><strong>ข้อมูลจากโหมดสาธิต</strong><br />ไม่ได้อ่านจากรูปนี้จริง</div></div>}
                  {current.duplicateOf && isPending(current.status) && <div className="banner warn"><TriangleAlert size={18} aria-hidden="true" /><div><strong>อาจเป็นใบซ้ำ</strong><br />เลขที่บิลและยอดตรงกับ {current.duplicateOf} — ตรวจก่อนยืนยัน</div></div>}
                  {isPending(current.status) && warn.map(w => <div className="banner warn" key={w.key}><TriangleAlert size={18} aria-hidden="true" /><div><strong>ยอดไม่ตรงกับใบเสร็จ</strong><br />ใบสั่งซื้อ ฿{money(current.total)} · ใบเสร็จ ฿{money(current.posTotal)} · ต่างกัน ฿{money(Math.abs(w.diff))} (อาจเป็นส่วนลด) — ตรวจแล้วจึงยืนยันได้</div></div>)}

                  <fieldset><legend>ข้อมูลบิล</legend>
                    <div className="grid2">
                      <TextField label="เลขที่บิล" required value={current.billNumber} onChange={v => update(current.id, 'billNumber', v)} locked={locked} error={err('billNumber')} unsure={unsure('billNumber')} />
                      <ThaiDateField key={`${current.id}-od`} label="วันที่สั่งซื้อ" value={current.orderDate} onChange={v => update(current.id, 'orderDate', v)} locked={locked} error={err('orderDate')} />
                      <TextField label="ยอดรวม (บาท)" required inputMode="decimal" value={current.total} onChange={v => update(current.id, 'total', v.replace(/[^\d.]/g, ''))} locked={locked} error={err('total')} unsure={unsure('total')} className="amount"
                        hint={Number(current.total) > 0 ? `= ฿${money(current.total)}` : undefined} />
                      <ThaiDateField key={`${current.id}-sd`} label="วันที่ต้องการจัดส่งพิเศษ" optional value={current.shipDate} onChange={v => update(current.id, 'shipDate', v)} locked={locked} error={err('shipDate')} />
                    </div>
                  </fieldset>

                  {/* เรียงช่องตามหน้า POS ของ JST: ชื่อผู้รับ → จังหวัด/เขต/แขวง → รายละเอียดที่อยู่ → เบอร์โทร → รหัสไปรษณีย์ */}
                  <fieldset className="jst-like"><legend>ผู้รับและที่อยู่จัดส่ง</legend>
                    <p className="hint jst-like-note">เรียงช่องแบบเดียวกับหน้า POS ของ JST</p>
                    <div className="stack">
                      <TextField label="ชื่อผู้รับ (ชื่อลูกค้า)" required value={current.customerName} onChange={v => update(current.id, 'customerName', v)} locked={locked} error={err('customerName')} unsure={unsure('customerName')} />
                      <AreaField key={`${current.id}-area`} province={current.province} district={current.district} subDistrict={current.subDistrict} postcode={current.postcode} locked={locked}
                        error={err('province') || err('district') || err('subDistrict')} unsure={unsure('province') || unsure('district') || unsure('subDistrict')}
                        onPick={a => Object.entries(a).forEach(([k, v]) => { if (v !== undefined && v !== current[k]) update(current.id, k, v); })} />
                      <TextField label="รายละเอียดที่อยู่ (บ้านเลขที่ / หมู่บ้าน / ซอย / ถนน)" required multiline value={current.address} onChange={v => update(current.id, 'address', v.replace(/\n/g, ' '))} locked={locked} error={err('address')} unsure={unsure('address')} />
                      <div className="grid2">
                        <TextField label="เบอร์โทรศัพท์" required inputMode="tel" maxLength={10} value={current.phone} onChange={v => update(current.id, 'phone', v.replace(/\D/g, ''))} locked={locked} error={err('phone')} unsure={unsure('phone')} />
                        <TextField label="รหัสไปรษณีย์" required inputMode="numeric" maxLength={5} value={current.postcode} onChange={v => update(current.id, 'postcode', v.replace(/\D/g, ''))} locked={locked} error={err('postcode')} unsure={unsure('postcode')} />
                      </div>
                      {current.address && current.province && <div className="jst-preview" aria-live="polite">
                        <span className="label">ที่อยู่ที่จะกรอกใน JST</span>
                        <p>{jstAddressLine(current)}</p>
                      </div>}
                    </div>
                  </fieldset>

                  <fieldset><legend>รายการสินค้า</legend>
                    {unsure('items') && <p className="unsure items-unsure"><TriangleAlert size={14} aria-hidden="true" />OCR ไม่แน่ใจ ตรวจสินค้า ขนาด และสีที่ติ๊กกับรูป</p>}
                    {current.items.length === 0 && <p className="hint">ยังไม่มีรายการสินค้า</p>}
                    {current.items.map((it, i) => <div className="item-row" key={i}>
                      <input aria-label={`สินค้า ${i + 1}`} placeholder="สินค้า" value={it.product} readOnly={locked} onChange={e => setItem(i, 'product', e.target.value)} />
                      <input aria-label={`ขนาด ${i + 1}`} placeholder="ขนาด" value={it.size} readOnly={locked} onChange={e => setItem(i, 'size', e.target.value)} />
                      <input aria-label={`สี ${i + 1}`} placeholder="สี" value={it.color} readOnly={locked} onChange={e => setItem(i, 'color', e.target.value)} />
                      <input aria-label={`จำนวน ${i + 1}`} placeholder="จำนวน" className="qty" inputMode="numeric" maxLength={3} title="จำนวนชิ้นจากใบเสร็จ — บอทใส่ใน JST ตามจำนวนนี้ (ว่าง = 1 ชิ้น)"
                        value={it.qty || ''} readOnly={locked} onChange={e => setItem(i, 'qty', e.target.value.replace(/\D/g, '').replace(/^0+/, ''))} />
                      <input aria-label={`SKU ${i + 1}`} placeholder="SKU" className={it.skuAuto && it.sku && !locked ? 'sku is-auto' : 'sku'} maxLength={100} autoCapitalize="characters" autoComplete="off" spellCheck={false}
                        value={it.sku || ''} title={it.sku || undefined} readOnly={locked} onChange={e => setItem(i, 'sku', e.target.value)} />
                      <button type="button" className="icon-btn danger" aria-label={`ลบรายการ ${i + 1}`} disabled={locked} onClick={() => update(current.id, 'items', current.items.filter((_, j) => j !== i))}><Trash2 size={18} /></button>
                    </div>)}
                    {autoSkus > 0 && <p className="hint sku-hint" role="status"><Check size={14} aria-hidden="true" />เติม SKU ที่เคยกรอกไว้ให้ {autoSkus} รายการ (ช่องสีเขียว) — ตรวจแล้วแก้ได้ถ้าไม่ตรง</p>}
                    {!locked && current.items.length > 0 && autoSkus === 0 && <p className="hint sku-hint">กรอก SKU ครั้งเดียว ระบบจะจำตาม สินค้า + ขนาด + สี แล้วเติมให้ใบถัดไปเอง</p>}
                    <button type="button" className="btn outline add" disabled={locked} onClick={() => update(current.id, 'items', [...current.items, emptyItem()])}><Plus size={18} aria-hidden="true" />เพิ่มรายการสินค้า</button>
                  </fieldset>

                  <fieldset><legend>หมายเหตุ</legend>
                    <TextField label="หมายเหตุ (ถ้ามี)" value={current.remark} onChange={v => update(current.id, 'remark', v)} locked={locked} />
                  </fieldset>
                </form>
              </div>
            </div>

            <JstPanel order={current} checked={!!jstChecked[current.id]} onCheck={v => setJstChecked(c => ({ ...c, [current.id]: v }))} />
            <div className="action-bar">
              <div className="ab-status" role="status">
                {save.state === 'conflict' ? <span className="save err"><TriangleAlert size={16} aria-hidden="true" />{save.message} <button className="link-btn" onClick={reload}>โหลดใหม่</button></span>
                  : save.state === 'error' ? <span className="save err"><TriangleAlert size={16} aria-hidden="true" />บันทึกไม่สำเร็จ: {save.message} <button className="link-btn" onClick={() => flush(current.id)}>ลองใหม่</button></span>
                    : locked ? <span className="save ok"><Check size={16} aria-hidden="true" />{current.status === 'rejected' ? 'ปฏิเสธแล้ว' : 'ข้อมูลถูกล็อกแล้ว'}</span>
                      : showErrors && errorCount ? <span className="save err"><TriangleAlert size={16} aria-hidden="true" />ต้องแก้อีก {errorCount} จุดก่อนยืนยัน</span>
                        : save.state === 'saving' ? <span className="save">กำลังบันทึก…</span>
                          : save.state === 'dirty' ? <span className="save">มีการแก้ไข กำลังจะบันทึกอัตโนมัติ…</span>
                            : <span className="save ok"><Check size={16} aria-hidden="true" />บันทึกอัตโนมัติแล้ว</span>}
              </div>
              <div className="ab-buttons">
                {isPending(current.status) && <>
                  <button className="btn outline" disabled={busy} onClick={() => setDialog({ type: 'reject' })}>ปฏิเสธใบนี้</button>
                  <button className="btn primary big" disabled={busy} onClick={requestConfirm}><Send size={18} aria-hidden="true" />ยืนยันข้อมูลถูกต้อง</button>
                </>}
                {current.status === 'confirmed' && <>
                  <button className="btn outline" disabled={busy} onClick={() => act('reopen')}>ย้อนกลับไปแก้ไข</button>
                  <button className="btn outline" disabled={busy} onClick={() => act('jst-done')}><Check size={18} aria-hidden="true" />ทำเครื่องหมายว่าลง JST แล้ว</button>
                  <button className="btn primary big" disabled={busy} onClick={sendOne}><Send size={18} aria-hidden="true" />ส่ง JST</button>
                </>}
                {current.status === 'queued' && <>
                  <button className="btn outline" disabled={busy} onClick={() => act('reopen')}>ย้อนกลับไปแก้ไข</button>
                  <button className="btn outline" disabled={busy} onClick={() => act('jst-cancel')}>ยกเลิกการส่ง</button>
                </>}
                {current.status === 'manual' && <>
                  <button className="btn outline" disabled={busy || (current.jstUnsure && !jstChecked[current.id])} onClick={() => act('reopen', current.jstUnsure ? { checked: true } : {})}>ย้อนกลับไปแก้ไข</button>
                  <button className="btn outline" disabled={busy} onClick={() => setDialog({ type: 'jstdone' })}><Check size={18} aria-hidden="true" />ลงเองแล้ว</button>
                  <button className="btn primary big" disabled={busy || (current.jstUnsure && !jstChecked[current.id])} onClick={sendOne}><Send size={18} aria-hidden="true" />ส่งใหม่</button>
                </>}
              </div>
            </div>
          </>}
        </section>
      </div>
    </div>

    {toast && <div className="toast" role="status"><Check size={18} aria-hidden="true" />{toast}<button aria-label="ปิดข้อความ" onClick={() => setToast('')}><X size={16} /></button></div>}

    {dialog && <dialog ref={dialogRef} className={`modal modal-${dialog.type}`} onCancel={() => setDialog(null)} onClick={e => { if (e.target === dialogRef.current) setDialog(null); }} aria-labelledby="modal-title">
      <div className="modal-header"><h2 id="modal-title">{{ image: `รูปต้นฉบับ · ${current?.code}`, ocr: 'ข้อความ OCR ดิบ', confirm: 'ยืนยันข้อมูลถูกต้อง', upload: 'อัปโหลดใบสั่งซื้อ', reject: 'ปฏิเสธใบนี้', delete: 'ลบใบนี้?', help: 'วิธีใช้งาน', line: 'กลุ่ม LINE ที่บอทอยู่', settings: 'ตั้งค่า', jstdone: 'ลงใน JST เองแล้ว', jstsend: `ส่ง ${dialog.orders?.length || 0} ใบเข้า JST?` }[dialog.type]}</h2><button className="icon-btn" aria-label="ปิด" onClick={() => setDialog(null)}><X size={20} /></button></div>
      {dialog.type === 'upload' && <UploadForm branches={branches} defaultBranch={branch === 'all' ? branches[0] : branch} ocr={auth.ocr} onDone={onUploaded} />}
      {dialog.type === 'line' && <LineGroups onBranchesChange={b => setAuth(a => ({ ...a, branches: b }))} onAuthError={handleAuthError} />}
      {dialog.type === 'settings' && <>
        <h3 className="set-title">ตัวอ่าน OCR</h3>
        <OcrSettings ocr={auth.ocr} onSaved={ocr => setAuth(a => ({ ...a, ocr }))} onAuthError={handleAuthError} />
        <JstSettings jst={auth.jst} onSaved={jst => setAuth(a => ({ ...a, jst }))} onAuthError={handleAuthError} />
      </>}
      {dialog.type === 'jstsend' && <>
        <p className="modal-desc">บอทจะลงใน JST ให้ทีละใบตามลำดับ ใบที่อยู่ในคิวยังกด "ยกเลิกการส่ง" ได้จนกว่าบอทจะเริ่มทำ</p>
        <ul className="send-list">{dialog.orders.map(o => <li key={o.id}><strong>{o.code}</strong> · {o.branch} · {o.customerName}</li>)}</ul>
        <div className="modal-actions"><button className="btn outline" onClick={() => setDialog(null)}>ยกเลิก</button><button className="btn primary" disabled={busy} onClick={sendTicked}><Send size={18} aria-hidden="true" />ส่ง</button></div>
      </>}
      {dialog.type === 'jstdone' && <JstDoneForm busy={busy} onSubmit={no => act('jst-done', { jstOrderNo: no })} />}
      {dialog.type === 'reject' && <RejectForm onSubmit={reason => act('reject', { reason })} />}
      {dialog.type === 'delete' && (() => { const d = orders.find(x => x.id === dialog.id); return d ? <>
        <p className="modal-desc">ใช้เมื่อระบบดึงใบมาผิดหรืออัปโหลดผิดรูป ใบและรูปจะถูกลบ แต่ประวัติการกระทำยังอยู่</p>
        <dl className="confirm">
          <div><dt>ใบสั่งซื้อ</dt><dd>{d.billNumber || 'ยังไม่มีเลขที่บิล'} ({d.code})</dd></div>
          <div><dt>ลูกค้า</dt><dd>{d.customerName || 'ยังไม่มีชื่อลูกค้า'}</dd></div>
          <div><dt>ยอดรวม</dt><dd className="confirm-total">{d.total ? `฿${money(d.total)}` : '—'}</dd></div>
        </dl>
        <div className="banner warn"><TriangleAlert size={18} aria-hidden="true" />ลบแล้วกู้คืนไม่ได้ ถ้าเป็นใบจริงแต่ไม่ถูกต้อง ให้ใช้ "ปฏิเสธใบนี้" แทน</div>
        <div className="modal-actions"><button className="btn outline" onClick={() => setDialog(null)}>ยกเลิก</button><button className="btn danger" disabled={busy} onClick={removeOrder}><Trash2 size={18} aria-hidden="true" />ลบใบนี้</button></div>
      </> : <p className="modal-desc">ไม่พบใบนี้แล้ว</p>; })()}
      {dialog.type === 'image' && current && <ImageViewer src={photoSrc} alt={`ภาพใบสั่งซื้อ ${current.code}`} />}
      {dialog.type === 'ocr' && current && <><p className="modal-desc">ข้อความที่ OCR อ่านได้ก่อนแก้ไข แยกจากฟอร์มที่คุณกำลังตรวจ (มีข้อมูลลูกค้า)</p><pre>{current.ocrRaw}</pre></>}
      {dialog.type === 'confirm' && current && <>
        <p className="modal-desc">ตรวจข้อมูลครั้งสุดท้าย เมื่อยืนยันแล้วข้อมูลจะถูกล็อก และใบนี้จะรอลงใน JST เพื่อส่งของให้ลูกค้า</p>
        <dl className="confirm">
          <div><dt>ใบสั่งซื้อ</dt><dd>{current.billNumber} ({current.code})</dd></div>
          <div><dt>วันที่สั่งซื้อ</dt><dd>{thaiDate(current.orderDate)}</dd></div>
          <div><dt>ลูกค้า</dt><dd>{current.customerName}</dd></div>
          <div><dt>เบอร์โทร</dt><dd>{current.phone}</dd></div>
          <div><dt>ที่อยู่จัดส่ง</dt><dd>{[current.address, current.subDistrict, current.district, current.province, current.postcode].join(' ')}</dd></div>
          <div><dt>สินค้า</dt><dd>{current.items.length} รายการ{noSku > 0 && current.items.length > 0 ? ` (ยังไม่มี SKU ${noSku} รายการ)` : ''}</dd></div>
          <div><dt>ยอดรวม</dt><dd className="confirm-total">฿{money(current.total)}</dd></div>
        </dl>
        {warn.length > 0 && <div className="banner warn"><TriangleAlert size={18} aria-hidden="true" />ยอดไม่ตรงกับใบเสร็จ ต่างกัน ฿{money(Math.abs(warn[0].diff))}</div>}
        <div className="modal-actions"><button className="btn outline" onClick={() => setDialog(null)}>กลับไปตรวจ</button><button className="btn primary" disabled={busy} onClick={() => act('confirm')}><Send size={18} aria-hidden="true" />ยืนยัน</button></div>
      </>}
      {dialog.type === 'help' && <><p className="modal-desc">ตรวจใบสั่งซื้อที่ Sales ส่งมา แล้วยืนยันข้อมูลเพื่อลงใน JST</p>
        <ol className="help-list"><li>กด "อัปโหลดใบสั่งซื้อ" เลือกรูปและสาขา ระบบจะอ่านข้อมูลให้</li><li>เทียบรูปทางซ้ายกับฟอร์มทางขวา แก้ช่องที่ผิด (ช่องสีเหลืองคือที่ OCR ไม่แน่ใจ)</li><li>ระบบบันทึกให้อัตโนมัติ ไม่ต้องกดบันทึก</li><li>กด "ยืนยันข้อมูลถูกต้อง" เมื่อครบถ้วน (ทุกรายการต้องมี SKU) ข้อมูลจะถูกล็อก แล้วไปที่แท็บ "รอลง JST"</li><li>ในแท็บ "รอลง JST" ติ๊กเลือกใบ (หรือ "เลือกทั้งหมด") แล้วกด "ส่ง JST" บอทจะลงใน JST ให้ทีละใบ</li><li>ใบที่ขึ้น "ต้องลงเอง" ให้ลงใน JST เองแล้วกด "ลงเองแล้ว" หรือแก้ปัญหาแล้วกด "ส่งใหม่"</li><li>ใบที่ไม่ใช่ใบสั่งซื้อหรือซ้ำ ให้กด "ปฏิเสธใบนี้" พร้อมเหตุผล</li></ol>
        <div className="notice">ใบสั่งซื้อมีข้อมูลส่วนบุคคลของลูกค้า ใช้เฉพาะในงานนี้ และออกจากระบบทุกครั้งเมื่อใช้เครื่องร่วมกัน</div></>}
    </dialog>}
  </div>;
}
