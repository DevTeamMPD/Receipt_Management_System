import React, { useEffect, useId, useRef, useState } from 'react';
import { TriangleAlert } from 'lucide-react';

// ช่อง "จังหวัด / เขต / แขวง" แบบเดียวกับหน้า POS ของ JST: พิมพ์ค้นหาแล้วเลือก (หรือพิมพ์เองโดยใช้ / คั่น)
// เลือกแล้วเติม จังหวัด · เขต/อำเภอ · แขวง/ตำบล และรหัสไปรษณีย์ให้พร้อมกัน
// ข้อมูลพื้นที่ (~270KB) โหลดตอนกดช่องนี้ครั้งแรกเท่านั้น
let areasPromise = null;
function loadAreas() {
  areasPromise ||= import('../server/ocr/thaiPostcodes.js').then(({ default: rows }) => {
    const out = [];
    for (const row of rows) {
      const [p, a, tambons] = row.split('|');
      for (const part of tambons.split(',')) {
        const [t, zips] = part.split('=');
        out.push({ t, a, p, zips: zips.split('/'), key: squash(`${t}|${a}|${p}`) });
      }
    }
    return out;
  });
  return areasPromise;
}

const squash = v => String(v ?? '').normalize('NFC').toLowerCase().replace(/\s/g, '');
const PREFIX = /^(แขวง|ตำบล|เขต|อำเภอ|จังหวัด|ต\.|อ\.|จ\.)/;
const ALIAS = { กทม: 'กรุงเทพมหานคร', กรุงเทพ: 'กรุงเทพมหานคร', 'กรุงเทพฯ': 'กรุงเทพมหานคร' };
const tokensOf = q => String(q).split(/[/,\s]+/).map(w => squash(w).replace(PREFIX, '')).map(w => ALIAS[w] || w).filter(Boolean);
export const areaText = (p, a, t) => [p, a, t].filter(Boolean).join(' / ');

// ค้นหาพื้นที่: ทุกคำต้องอยู่ในชื่อ ตำบล/อำเภอ/จังหวัด หรือเป็นรหัสไปรษณีย์ · ตำบลที่ขึ้นต้นด้วยคำค้นมาก่อน
export function searchAreas(areas, query, postcode = '', limit = 8) {
  const words = tokensOf(query);
  if (!words.length) return /^\d{5}$/.test(postcode) ? areas.filter(x => x.zips.includes(postcode)).slice(0, limit) : [];
  const hits = [];
  for (const x of areas) {
    if (!words.every(w => (/^\d+$/.test(w) ? x.zips.some(z => z.startsWith(w)) : x.key.includes(w)))) continue;
    const t = squash(x.t);
    let score = 0;
    for (const w of words) score += t === w ? 4 : t.startsWith(w) ? 2 : squash(x.a).startsWith(w) || squash(x.p).startsWith(w) ? 1 : 0;
    if (postcode && x.zips.includes(postcode)) score += 3;
    hits.push([score, x]);
  }
  return hits.sort((a, b) => b[0] - a[0]).slice(0, limit).map(h => h[1]);
}

export default function AreaField({ province, district, subDistrict, postcode, onPick, locked, error, unsure }) {
  const id = useId();
  const listId = `${id}-list`;
  const errId = `${id}-e`;
  const shown = areaText(province, district, subDistrict);
  const [query, setQuery] = useState(null); // null = ไม่ได้พิมพ์อยู่ (แสดงค่าปัจจุบัน)
  const [areas, setAreas] = useState(null);
  const [open, setOpen] = useState(false);
  const [active, setActive] = useState(0);
  const picked = useRef(false);
  const options = areas && open ? searchAreas(areas, query ?? '', postcode) : [];
  useEffect(() => { setActive(0); }, [query]);

  function choose(x) {
    picked.current = true;
    onPick({ province: x.p, district: x.a, subDistrict: x.t, postcode: x.zips.includes(postcode) ? postcode : x.zips[0] });
    setQuery(null);
    setOpen(false);
  }
  // พิมพ์เองโดยไม่เลือกจากรายการ: แยกด้วย / เป็น จังหวัด / เขต / แขวง (เหมือน JST)
  function commitTyped() {
    if (picked.current || query === null) { picked.current = false; setQuery(null); return; }
    const parts = query.split('/').map(s => s.trim());
    if (query.trim() && parts.length === 3 && parts.every(Boolean)) onPick({ province: parts[0], district: parts[1], subDistrict: parts[2] });
    else if (!query.trim()) onPick({ province: '', district: '', subDistrict: '' });
    setQuery(null);
  }
  function onKeyDown(e) {
    if (!open || !options.length) { if (e.key === 'ArrowDown') setOpen(true); return; }
    if (e.key === 'ArrowDown') { e.preventDefault(); setActive(i => (i + 1) % options.length); }
    else if (e.key === 'ArrowUp') { e.preventDefault(); setActive(i => (i - 1 + options.length) % options.length); }
    else if (e.key === 'Enter') { e.preventDefault(); choose(options[active]); }
    else if (e.key === 'Escape') { setOpen(false); setQuery(null); }
  }

  return <div className="field wide area-field">
    <label htmlFor={id}><span className="req" aria-hidden="true">*</span>จังหวัด / เขต / แขวง{unsure && <span className="unsure"><TriangleAlert size={14} aria-hidden="true" />OCR ไม่แน่ใจ ตรวจกับรูป</span>}</label>
    <div className="combo">
      <input id={id} role="combobox" aria-expanded={options.length > 0} aria-controls={listId} aria-autocomplete="list" autoComplete="off"
        aria-activedescendant={options.length ? `${listId}-${active}` : undefined}
        placeholder="พิมพ์ค้นหา เช่น คันนายาว หรือ 10230 (หรือกรอกเอง จังหวัด/เขต/แขวง)"
        value={query ?? shown} readOnly={locked}
        aria-invalid={error ? 'true' : undefined} aria-describedby={error ? errId : undefined} className={unsure && !error ? 'is-unsure' : ''}
        onFocus={() => { if (locked) return; setOpen(true); if (!areas) loadAreas().then(setAreas); }}
        onChange={e => { picked.current = false; setQuery(e.target.value); setOpen(true); }}
        onBlur={() => { setOpen(false); commitTyped(); }}
        onKeyDown={onKeyDown} />
      {options.length > 0 && <ul className="combo-list" id={listId} role="listbox" aria-label="พื้นที่ที่ตรงกับคำค้น">
        {options.map((x, i) => <li key={`${x.p}|${x.a}|${x.t}`} id={`${listId}-${i}`} role="option" aria-selected={i === active}
          onMouseDown={e => { e.preventDefault(); choose(x); }} onMouseEnter={() => setActive(i)}>
          <span>{areaText(x.p, x.a, x.t)}</span><span className="zip">{x.zips.join(', ')}</span>
        </li>)}
      </ul>}
    </div>
    {error && <p className="error" id={errId}><TriangleAlert size={14} aria-hidden="true" />{error}</p>}
  </div>;
}
