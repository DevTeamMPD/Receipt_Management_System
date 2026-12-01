import React, { useId, useState } from 'react';
import { Check, TriangleAlert } from 'lucide-react';
import { api, ApiError } from './api.js';

// ผู้ดูแลตั้งพนักงานขายที่บอทเลือกในหน้า POS ของ JST — มีผลกับใบถัดไปที่บอททำ
export default function JstSettings({ jst, onSaved, onAuthError }) {
  const id = useId();
  const [value, setValue] = useState(jst?.salesperson || '');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [saved, setSaved] = useState(false);

  async function save(e) {
    e.preventDefault();
    setBusy(true); setError(''); setSaved(false);
    try {
      const d = await api.setJstSettings(value.trim());
      onSaved(d.jst);
      setValue(d.jst.salesperson);
      setSaved(true);
    } catch (err) {
      if (onAuthError?.(err)) return;
      setError(err instanceof ApiError ? err.message : 'บันทึกไม่สำเร็จ');
    } finally { setBusy(false); }
  }

  return <form onSubmit={save} className="jst-set">
    <h3>ส่งเข้า JST</h3>
    <div className="field"><label htmlFor={id}>พนักงานขายใน JST</label>
      <input id={id} type="email" value={value} maxLength={200} disabled={busy} onChange={e => { setValue(e.target.value); setSaved(false); }} /></div>
    <p className="hint">บอทเลือกชื่อนี้ในช่อง "พนักงานขาย" ทุกใบ</p>
    {error && <div className="banner bad" role="alert"><TriangleAlert size={18} aria-hidden="true" />{error}</div>}
    {saved && <div className="banner info" role="status"><Check size={18} aria-hidden="true" />บันทึกพนักงานขายแล้ว</div>}
    <div className="modal-actions"><button className="btn primary" disabled={busy || !value.trim()}>{busy ? 'กำลังบันทึก…' : 'บันทึกพนักงานขาย'}</button></div>
  </form>;
}
