import React, { useEffect, useRef } from 'react';
import { Send } from 'lucide-react';

// แท็บ "รอลง JST": ติ๊ก "เลือกทั้งหมด" = ทุกใบที่ส่งได้ตามตัวกรองสาขา/คำค้นที่ใช้อยู่
export function SelectAll({ count, selectedCount, onToggle }) {
  const ref = useRef(null);
  useEffect(() => { if (ref.current) ref.current.indeterminate = selectedCount > 0 && selectedCount < count; }, [count, selectedCount]);
  if (!count) return null;
  return <label className="select-all">
    <input ref={ref} type="checkbox" checked={selectedCount > 0 && selectedCount === count} onChange={e => onToggle(e.target.checked)} />
    เลือกทั้งหมด ({count})
  </label>;
}

// แถบล่างของรายการ: แสดงเมื่อติ๊กอย่างน้อย 1 ใบ
export function SendBar({ count, busy, onSend }) {
  if (!count) return null;
  return <div className="send-bar"><button className="btn primary big" disabled={busy} onClick={onSend}><Send size={18} aria-hidden="true" />ส่ง JST ({count} ใบ)</button></div>;
}
