import { test, expect } from '@playwright/test';
import { supabase } from '../server/supabase.js';
import { ANON, URL_ } from './helpers/fakeSupabase.js';

test('the database SKU guard comes back as a needs_sku error', async () => {
  const fetchImpl = async () => ({ ok: false, status: 400, text: async () => JSON.stringify({ code: 'P0001', message: 'jst_needs_sku' }) });
  const db = supabase({ SUPABASE_URL: URL_, SUPABASE_ANON_KEY: ANON }, fetchImpl);
  const err = await db.rest('t', 'PATCH', 'receipt_orders?id=eq.x', { body: {} }).catch(e => e);
  expect(err.status).toBe(422);
  expect(err.code).toBe('needs_sku');
  expect(err.message).toBe('ทุกรายการต้องมี SKU ก่อนส่ง JST');
});
