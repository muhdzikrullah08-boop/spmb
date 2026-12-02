/**
 * SPMB Ponpes Abu Hurairah - backend Cloudflare Pages Functions.
 * Database tetap Google Spreadsheet (lewat Google Sheets API + service account).
 *
 * Environment variables / secrets (Cloudflare Pages > Settings > Variables and Secrets):
 *   SPREADSHEET_ID, GOOGLE_SERVICE_ACCOUNT_EMAIL, GOOGLE_PRIVATE_KEY,
 *   PEPPER (salin dari Script Properties lama agar password lama tetap valid),
 *   TOKEN_SECRET (string acak panjang), DOKU_ENV, DOKU_CLIENT_ID, DOKU_SECRET_KEY
 *   DEBUG=true (opsional), KV (binding KV opsional untuk batas percobaan login)
 */

const CFG = {
  LEMBAGA: ['SMP IT PUTRA', 'SMP IT PUTRI'],
  LOKASI: 'SUMBAWA',
  TAHUN: '2027',
  BIAYA: 300000,
  PAY_DUE_MINUTES: 60,
  SESSION_TTL: 21600,
  HASH_ROUNDS: 500,
  MAX_LOGIN_FAIL: 5,
  PEKERJAAN: ['PNS', 'TNI / Polri', 'Guru / Dosen', 'Dokter / Tenaga kesehatan', 'Pegawai swasta', 'Wiraswasta', 'Pedagang', 'Petani / Pekebun', 'Nelayan', 'Buruh', 'Tidak bekerja', 'Lainnya'],
  PENGHASILAN: ['Kurang dari 1.000.000', '1.000.000 - 2.000.000', '2.000.000 - 5.000.000', '5.000.000 - 10.000.000', '10.000.000 - 15.000.000', '15.000.000 - 20.000.000', 'Lebih dari 20.000.000', 'Tidak berpenghasilan']
};
const SH = { AKUN: 'Akun', ORDER: 'Order', LOG: 'Log', DATA: 'Data', FOTO: 'Foto' };
const AKUN_HEAD = ['id', 'no_pendaftaran', 'nama', 'tgl_lahir', 'wa', 'lokasi', 'lembaga', 'salt', 'hash', 'status', 'dibuat', 'diaktifkan'];
const ORDER_HEAD = ['order_id', 'akun_id', 'jumlah', 'status', 'pay_url', 'dibuat', 'dibayar', 'raw'];
const LOG_HEAD = ['waktu', 'kode', 'sumber', 'pesan', 'stack'];
const P_KEYS = ['nama', 'nik', 'kk', 'tgl', 'pekerjaan', 'penghasilan', 'wa'];
const DATA_KEYS = ['nik', 'kk', 'nisn', 'tempat_lahir', 'jk', 'anak_ke', 'hobi', 'alamat', 'rt', 'rw', 'dusun', 'provinsi', 'kabupaten', 'kecamatan',
  'sekolah_nama', 'sekolah_provinsi', 'sekolah_kabupaten', 'sekolah_kecamatan']
  .concat(['hidup'].concat(P_KEYS).map(k => 'ayah_' + k), ['hidup'].concat(P_KEYS).map(k => 'ibu_' + k),
    ['wali_tipe', 'wali_hubungan', 'wali_jk'], P_KEYS.map(k => 'wali_' + k));
const DATA_HEAD = ['akun_id', 'no_pendaftaran', 'nama'].concat(DATA_KEYS, ['diperbarui']);
const FOTO_HEAD = ['akun_id', 'foto', 'diperbarui'];
const DATA_REQ = [['nik', 'NIK'], ['kk', 'Nomor Kartu Keluarga'], ['tempat_lahir', 'Tempat lahir'], ['jk', 'Jenis kelamin'], ['anak_ke', 'Anak ke-'], ['hobi', 'Hobi'],
  ['alamat', 'Alamat'], ['rt', 'RT'], ['rw', 'RW'], ['dusun', 'Dusun'], ['provinsi', 'Provinsi'], ['kabupaten', 'Kabupaten/Kota'], ['kecamatan', 'Kecamatan'],
  ['ayah_nama', 'Data ayah'], ['ibu_nama', 'Data ibu'], ['wali_tipe', 'Pilihan wali']];

class UserErr extends Error {}
const fail = (m) => { throw new UserErr(m); };
const enc = new TextEncoder();

/* ============================== util ============================== */
const b64 = (buf) => { let s = ''; const u = new Uint8Array(buf); for (let i = 0; i < u.length; i++) s += String.fromCharCode(u[i]); return btoa(s); };
const b64url = (buf) => b64(buf).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
const b64urlStr = (s) => b64url(enc.encode(s));
const fromB64urlStr = (s) => { s = s.replace(/-/g, '+').replace(/_/g, '/'); while (s.length % 4) s += '='; return new TextDecoder().decode(Uint8Array.from(atob(s), c => c.charCodeAt(0))); };
const nowWita = () => new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 19).replace('T', ' ');
const parseTs = (v) => new Date(String(v).replace(' ', 'T') + '+08:00').getTime();
const uuid = () => crypto.randomUUID();
const hmacKey = (keyBytes) => crypto.subtle.importKey('raw', keyBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
const hmac = async (key, data) => crypto.subtle.sign('HMAC', key, typeof data === 'string' ? enc.encode(data) : data);

function safeEq(a, b) {
  if (a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

/* ============================== Google Sheets API ============================== */
let gTok = null, gTokExp = 0, readyFlag = false;

async function googleToken(env) {
  if (gTok && Date.now() < gTokExp - 60000) return gTok;
  const iat = Math.floor(Date.now() / 1000);
  const head = b64urlStr(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const claim = b64urlStr(JSON.stringify({
    iss: env.GOOGLE_SERVICE_ACCOUNT_EMAIL, scope: 'https://www.googleapis.com/auth/spreadsheets',
    aud: 'https://oauth2.googleapis.com/token', iat, exp: iat + 3600
  }));
  const pem = String(env.GOOGLE_PRIVATE_KEY || '').replace(/\\n/g, '\n').replace(/-----[^-]+-----/g, '').replace(/[^A-Za-z0-9+\/=]/g, '');
  if (pem.length < 200) throw new Error('GOOGLE_PRIVATE_KEY kosong atau terlalu pendek (' + pem.length + ' karakter). Tempel ulang seluruh private_key.');
  const key = await crypto.subtle.importKey('pkcs8', Uint8Array.from(atob(pem), c => c.charCodeAt(0)), { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, enc.encode(head + '.' + claim));
  const r = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: 'grant_type=' + encodeURIComponent('urn:ietf:params:oauth:grant-type:jwt-bearer') + '&assertion=' + head + '.' + claim + '.' + b64url(sig)
  });
  const j = await r.json();
  if (!j.access_token) throw new Error('Token Google gagal: ' + JSON.stringify(j).slice(0, 200));
  gTok = j.access_token; gTokExp = Date.now() + (j.expires_in || 3600) * 1000;
  return gTok;
}

async function sheetsApi(env, path, method, body) {
  if (!env.SPREADSHEET_ID) throw cfgErr('SPREADSHEET_ID');
  const url = 'https://sheets.googleapis.com/v4/spreadsheets/' + env.SPREADSHEET_ID + path;
  const r = await fetch(url, {
    method: method || 'GET',
    headers: { Authorization: 'Bearer ' + await googleToken(env), 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined
  });
  const t = await r.text();
  if (!r.ok) throw new Error('Sheets API ' + r.status + ': ' + t.slice(0, 300));
  return t ? JSON.parse(t) : {};
}
const rng = (s) => encodeURIComponent(s);
async function getRows(env, range) {
  const j = await sheetsApi(env, '/values/' + rng(range) + '?valueRenderOption=FORMATTED_VALUE&majorDimension=ROWS');
  return j.values || [];
}
async function putRow(env, range, row) {
  await sheetsApi(env, '/values/' + rng(range) + '?valueInputOption=RAW', 'PUT', { values: [row] });
}
async function appendRow(env, sheet, row) {
  const j = await sheetsApi(env, '/values/' + rng(sheet + '!A1') + ':append?valueInputOption=RAW&insertDataOption=INSERT_ROWS', 'POST', { values: [row] });
  const m = /!([A-Z]+)(\d+)/.exec((j.updates && j.updates.updatedRange) || '');
  return m ? Number(m[2]) : 0;
}
const colL = (n) => { let s = ''; while (n > 0) { const m = (n - 1) % 26; s = String.fromCharCode(65 + m) + s; n = Math.floor((n - 1) / 26); } return s; };
const pad = (r, n) => { const o = []; for (let i = 0; i < n; i++) o.push(r[i] == null ? '' : String(r[i])); return o; };

async function ready(env) {
  if (readyFlag) return;
  const meta = await sheetsApi(env, '?fields=sheets.properties.title');
  const have = (meta.sheets || []).map(s => s.properties.title);
  const need = [[SH.AKUN, AKUN_HEAD], [SH.ORDER, ORDER_HEAD], [SH.LOG, LOG_HEAD], [SH.DATA, DATA_HEAD], [SH.FOTO, FOTO_HEAD]];
  const missing = need.filter(n => have.indexOf(n[0]) < 0);
  if (missing.length) {
    await sheetsApi(env, ':batchUpdate', 'POST', { requests: missing.map(n => ({ addSheet: { properties: { title: n[0], gridProperties: { frozenRowCount: 1 } } } })) });
    for (const n of missing) await putRow(env, n[0] + '!A1:' + colL(n[1].length) + '1', n[1]);
  }
  readyFlag = true;
}

async function logError(env, source, e, ref) {
  try {
    console.error(source, e && e.stack ? e.stack : e);
    await appendRow(env, SH.LOG, [nowWita(), ref || '', source, String((e && e.message) || e).slice(0, 500), String((e && e.stack) || '').slice(0, 1500)]);
  } catch (x) { /* abaikan */ }
}
function cfgErr(name) { const e = new UserErr('Pengaturan server belum lengkap: ' + name + '. Hubungi panitia.'); e.cfg = true; return e; }

/* ============================== data akses ============================== */
const mapAkun = (r, row) => { r = pad(r, 12); return { row, id: r[0], no: r[1], nama: r[2], tgl: r[3], wa: r[4], lokasi: r[5], lembaga: r[6], salt: r[7], hash: r[8], status: r[9] }; };
const publicAkun = (a) => ({ nama: a.nama, no: a.no, lembaga: a.lembaga, lokasi: a.lokasi, tgl: a.tgl, wa: a.wa, status: a.status });

async function rowOf(env, sheet, id) {
  const col = await getRows(env, sheet + '!A:A');
  for (let i = 1; i < col.length; i++) if (String(col[i][0]) === id) return i + 1;
  return 0;
}
async function akunRows(env) { return (await getRows(env, SH.AKUN + '!A2:L')).map((r, i) => mapAkun(r, i + 2)); }
async function findAkunByWa(env, wa) { return (await akunRows(env)).find(a => a.wa === wa) || null; }
async function findAkunById(env, id) {
  const row = await rowOf(env, SH.AKUN, id);
  if (!row) return null;
  const v = await getRows(env, SH.AKUN + '!A' + row + ':L' + row);
  return mapAkun(v[0] || [], row);
}
async function orderRows(env) {
  return (await getRows(env, SH.ORDER + '!A2:F')).map((r, i) => { r = pad(r, 6); return { row: i + 2, id: r[0], akunId: r[1], status: r[3], url: r[4], dibuat: r[5] }; });
}
async function latestOrder(env, akunId, status) {
  const rows = await orderRows(env);
  for (let i = rows.length - 1; i >= 0; i--) if (rows[i].akunId === akunId && rows[i].status === status) return rows[i];
  return null;
}

/* ============================== keamanan ============================== */
async function hashPw(env, password, salt) {
  if (!env.PEPPER) throw cfgErr('PEPPER');
  const key = await hmacKey(enc.encode(salt + env.PEPPER));
  let b = await hmac(key, enc.encode(password));
  for (let i = 1; i < CFG.HASH_ROUNDS; i++) b = await hmac(key, b);
  return b64(b);
}
async function makeToken(env, scope, id, ttl) {
  if (!env.TOKEN_SECRET) throw cfgErr('TOKEN_SECRET');
  const p = b64urlStr(JSON.stringify({ s: scope, id, exp: Math.floor(Date.now() / 1000) + ttl }));
  const sig = b64url(await hmac(await hmacKey(enc.encode(env.TOKEN_SECRET)), p));
  return p + '.' + sig;
}
async function readToken(env, t, scopes) {
  if (!env.TOKEN_SECRET) throw cfgErr('TOKEN_SECRET');
  const parts = String(t || '').split('.');
  if (parts.length !== 2) fail('Sesi berakhir. Silakan masuk lagi.');
  const sig = b64url(await hmac(await hmacKey(enc.encode(env.TOKEN_SECRET)), parts[0]));
  if (!safeEq(sig, parts[1])) fail('Sesi berakhir. Silakan masuk lagi.');
  let o; try { o = JSON.parse(fromB64urlStr(parts[0])); } catch (e) { fail('Sesi berakhir. Silakan masuk lagi.'); }
  if (!o.exp || o.exp < Date.now() / 1000) fail('Sesi berakhir. Silakan masuk lagi.');
  if (scopes.indexOf(o.s) < 0) fail('Sesi tidak berlaku.');
  const a = await findAkunById(env, o.id);
  if (!a) fail('Akun tidak ditemukan.');
  return a;
}
function normWa(v) {
  let n = String(v || '').replace(/\D/g, '');
  if (n.indexOf('62') === 0) n = n.slice(2); else if (n.indexOf('0') === 0) n = n.slice(1);
  if (!/^8\d{8,11}$/.test(n)) fail('Nomor WhatsApp tidak valid. Contoh: 81234567890.');
  return '62' + n;
}
function checkTgl(s) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) fail('Isi tanggal lahir.');
  const d = new Date(s + 'T00:00:00Z');
  if (isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== s) fail('Tanggal lahir tidak valid.');
  const now = new Date();
  if (d > now) fail('Tanggal lahir tidak boleh di masa depan.');
  if (now.getUTCFullYear() - d.getUTCFullYear() < 5) fail('Tanggal lahir tidak masuk akal. Periksa lagi.');
  return s;
}
function passwordError(p) {
  if (p.length < 7) return 'Password minimal 7 karakter.';
  if (/\s/.test(p)) return 'Password tidak boleh memakai spasi.';
  if (!/[A-Z]/.test(p)) return 'Password harus punya huruf besar.';
  if (!/[a-z]/.test(p)) return 'Password harus punya huruf kecil.';
  if (!/[^A-Za-z0-9]/.test(p)) return 'Password harus punya karakter khusus.';
  return '';
}

/* ============================== DOKU ============================== */
async function dokuRequest(env, method, target, bodyObj) {
  const prod = String(env.DOKU_ENV || 'production') !== 'sandbox';
  const base = prod ? 'https://api.doku.com' : 'https://api-sandbox.doku.com';
  const clientId = env.DOKU_CLIENT_ID, secret = env.DOKU_SECRET_KEY;
  if (!clientId || !secret) throw cfgErr('DOKU_CLIENT_ID / DOKU_SECRET_KEY');
  const reqId = uuid(), ts = new Date().toISOString().slice(0, 19) + 'Z';
  const lines = ['Client-Id:' + clientId, 'Request-Id:' + reqId, 'Request-Timestamp:' + ts, 'Request-Target:' + target];
  let payload = null;
  if (bodyObj) {
    payload = JSON.stringify(bodyObj);
    lines.push('Digest:' + b64(await crypto.subtle.digest('SHA-256', enc.encode(payload))));
  }
  const sig = b64(await hmac(await hmacKey(enc.encode(secret)), lines.join('\n')));
  const headers = { 'Client-Id': clientId, 'Request-Id': reqId, 'Request-Timestamp': ts, Signature: 'HMACSHA256=' + sig };
  if (payload) headers['Content-Type'] = 'application/json';
  let res;
  try { res = await fetch(base + target, { method: method.toUpperCase(), headers, body: payload || undefined }); }
  catch (e) { await logError(env, 'fetch DOKU ' + target, e, 'FETCH'); fail('Layanan pembayaran belum bisa dihubungi. Coba lagi sebentar.'); }
  const text = await res.text();
  let json = {}; try { json = JSON.parse(text); } catch (e) { /* bukan JSON */ }
  return { code: res.status, json, text };
}
async function createDokuOrder(env, a, origin) {
  const d = new Date(Date.now() + 8 * 3600e3).toISOString();
  const inv = 'SPMB-' + d.slice(2, 4) + d.slice(5, 7) + d.slice(8, 10) + d.slice(11, 13) + d.slice(14, 16) + d.slice(17, 19) + '-' + a.id;
  const r = await dokuRequest(env, 'post', '/checkout/v1/payment', {
    order: { amount: CFG.BIAYA, invoice_number: inv, currency: 'IDR', callback_url: origin + '/?paid=1', auto_redirect: true },
    payment: { payment_due_date: CFG.PAY_DUE_MINUTES },
    customer: { id: a.id, name: a.nama }
  });
  const url = (r.json && r.json.response && r.json.response.payment && r.json.response.payment.url) || '';
  await appendRow(env, SH.ORDER, [inv, a.id, CFG.BIAYA, url ? 'PENDING' : 'ERROR', url, nowWita(), '', r.text.slice(0, 45000)]);
  if (!url) {
    await logError(env, 'DOKU buat tagihan', new Error('HTTP ' + r.code + ' ' + r.text.slice(0, 400)), 'DOKU');
    fail('Tagihan belum bisa dibuat. Coba lagi sebentar atau hubungi panitia.');
  }
  return { url, inv };
}
async function syncOrder(env, inv, rawNotif) {
  const o = (await orderRows(env)).find(x => x.id === inv);
  if (!o || o.status === 'SUCCESS') return;
  const r = await dokuRequest(env, 'get', '/orders/v1/status/' + encodeURIComponent(inv), null);
  if (r.code !== 200) { await logError(env, 'DOKU cek status ' + inv, new Error('HTTP ' + r.code + ' ' + r.text.slice(0, 300)), 'DOKU'); return; }
  const st = String((r.json && r.json.transaction && r.json.transaction.status) || '').toUpperCase();
  if (st !== 'SUCCESS' && st !== 'FAILED' && st !== 'EXPIRED') return;
  await putRow(env, SH.ORDER + '!D' + o.row, [st]);
  await putRow(env, SH.ORDER + '!H' + o.row, [(rawNotif || r.text).slice(0, 45000)]);
  if (st === 'SUCCESS') {
    await putRow(env, SH.ORDER + '!G' + o.row, [nowWita()]);
    const a = await findAkunById(env, o.akunId);
    if (a && a.status !== 'AKTIF') {
      await putRow(env, SH.AKUN + '!J' + a.row, ['AKTIF']);
      await putRow(env, SH.AKUN + '!L' + a.row, [nowWita()]);
    }
  }
}
async function syncLatest(env, a) {
  const o = await latestOrder(env, a.id, 'PENDING');
  if (o) await syncOrder(env, o.id, '');
}

/* ============================== portal ============================== */
async function readData(env, id) {
  const r = await rowOf(env, SH.DATA, id);
  if (!r) return null;
  const v = pad((await getRows(env, SH.DATA + '!A' + r + ':' + colL(DATA_HEAD.length) + r))[0] || [], DATA_HEAD.length);
  const o = {};
  DATA_KEYS.forEach(k => { o[k] = v[DATA_HEAD.indexOf(k)]; });
  return o;
}
async function fotoVal(env, id) {
  const r = await rowOf(env, SH.FOTO, id);
  if (!r) return '';
  const v = await getRows(env, SH.FOTO + '!B' + r);
  return (v[0] && v[0][0]) || '';
}
async function portal(env, a) {
  const [d, hasFoto] = await Promise.all([readData(env, a.id), rowOf(env, SH.FOTO, a.id).then(r => r ? getRows(env, SH.FOTO + '!B' + r).then(v => !!(v[0] && v[0][0])) : false)]);
  const kurang = DATA_REQ.filter(p => !d || !String(d[p[0]] || '').trim()).map(p => p[1]);
  let hp = a.wa;
  if (d) { const w = d.wali_tipe === 'IBU' ? d.ibu_wa : (d.wali_tipe === 'LAIN' ? d.wali_wa : d.ayah_wa); if (w) hp = w; }
  return { ok: true, akun: publicAkun(a), data: d, hasFoto, kurang, hp, asal: (d && d.sekolah_nama) || '' };
}
async function authAkun(env, t) {
  const a = await readToken(env, t, ['auth']);
  if (a.status !== 'AKTIF') fail('Pembayaran belum selesai.');
  return a;
}

function cleanData(d) {
  const o = {};
  const S = (k, l, max, req) => { const s = String(d[k] == null ? '' : d[k]).replace(/\s+/g, ' ').trim().slice(0, max || 100); if (req && !s) fail(l + ' wajib diisi.'); return s; };
  const N = (k, l, len, req) => { const s = String(d[k] || '').replace(/\D/g, ''); if (!s) { if (req) fail(l + ' wajib diisi.'); return ''; } if (s.length !== len) fail(l + ' harus ' + len + ' digit.'); return s; };
  const T = (k, l, req) => {
    const s = String(d[k] || '');
    if (!s) { if (req) fail(l + ' wajib diisi.'); return ''; }
    const t = new Date(s + 'T00:00:00Z');
    if (!/^\d{4}-\d{2}-\d{2}$/.test(s) || isNaN(t.getTime()) || t > new Date() || t.getUTCFullYear() < 1920) fail(l + ' tidak valid.');
    return s;
  };
  const L = (k, l, list, req) => { const s = S(k, l, 60, req); if (s && list.indexOf(s) < 0) fail(l + ' tidak valid.'); return s; };
  const R = (k, l) => { const s = String(d[k] || '').replace(/\D/g, ''); if (!s || s.length > 3) fail(l + ' wajib diisi (maksimal 3 angka).'); return s; };
  const JK = (k, l) => { const s = S(k, l, 10, 1); if (['Laki-laki', 'Perempuan'].indexOf(s) < 0) fail(l + ' tidak valid.'); return s; };
  const P = (p, lb, alive) => {
    o[p + '_nama'] = S(p + '_nama', 'Nama ' + lb, 80, 1);
    o[p + '_nik'] = N(p + '_nik', 'NIK ' + lb, 16, alive);
    o[p + '_kk'] = N(p + '_kk', 'Nomor KK ' + lb, 16, alive);
    o[p + '_tgl'] = T(p + '_tgl', 'Tanggal lahir ' + lb, alive);
    o[p + '_pekerjaan'] = alive ? L(p + '_pekerjaan', 'Pekerjaan ' + lb, CFG.PEKERJAAN, 1) : '';
    o[p + '_penghasilan'] = alive ? L(p + '_penghasilan', 'Penghasilan ' + lb, CFG.PENGHASILAN, 1) : '';
    o[p + '_wa'] = alive ? normWa(d[p + '_wa']) : '';
  };
  o.nik = N('nik', 'NIK', 16, 1);
  o.kk = N('kk', 'Nomor Kartu Keluarga', 16, 1);
  o.nisn = N('nisn', 'NISN', 10, 0);
  o.tempat_lahir = S('tempat_lahir', 'Tempat lahir', 60, 1);
  o.jk = JK('jk', 'Jenis kelamin');
  const ak = Number(d.anak_ke);
  if (!(ak >= 1 && ak <= 30)) fail('Anak ke- harus angka 1 sampai 30.');
  o.anak_ke = String(Math.floor(ak));
  o.hobi = S('hobi', 'Hobi', 60, 1);
  o.alamat = S('alamat', 'Alamat', 200, 1);
  o.rt = R('rt', 'RT'); o.rw = R('rw', 'RW');
  o.dusun = S('dusun', 'Dusun', 60, 1);
  o.provinsi = S('provinsi', 'Provinsi', 60, 1);
  o.kabupaten = S('kabupaten', 'Kabupaten / Kota', 60, 1);
  o.kecamatan = S('kecamatan', 'Kecamatan', 60, 1);
  o.sekolah_nama = S('sekolah_nama', 'Nama sekolah asal', 80, 0);
  o.sekolah_provinsi = S('sekolah_provinsi', 'Provinsi sekolah', 60, 0);
  o.sekolah_kabupaten = S('sekolah_kabupaten', 'Kabupaten sekolah', 60, 0);
  o.sekolah_kecamatan = S('sekolah_kecamatan', 'Kecamatan sekolah', 60, 0);
  ['ayah', 'ibu'].forEach(p => { o[p + '_hidup'] = d[p + '_hidup'] === 'TIDAK' ? 'TIDAK' : 'YA'; P(p, p, o[p + '_hidup'] === 'YA'); });
  const wt = String(d.wali_tipe || '');
  if (['AYAH', 'IBU', 'LAIN'].indexOf(wt) < 0) fail('Pilih yang menjadi wali.');
  if (wt === 'AYAH' && o.ayah_hidup !== 'YA') fail('Ayah sudah meninggal, pilih wali lain.');
  if (wt === 'IBU' && o.ibu_hidup !== 'YA') fail('Ibu sudah meninggal, pilih wali lain.');
  o.wali_tipe = wt;
  if (wt === 'LAIN') {
    o.wali_hubungan = S('wali_hubungan', 'Hubungan wali', 40, 1);
    o.wali_jk = JK('wali_jk', 'Jenis kelamin wali');
    P('wali', 'wali', true);
  }
  return o;
}

/* ============================== API ============================== */
const API = {
  async api_register(env, origin, [d]) {
    d = d || {};
    const lembaga = String(d.lembaga || '').trim().toUpperCase();
    if (CFG.LEMBAGA.indexOf(lembaga) < 0) fail('Pilih lembaga tujuan.');
    const nama = String(d.nama || '').replace(/\s+/g, ' ').trim();
    if (nama.length < 3 || nama.length > 80) fail('Nama calon santri harus 3 sampai 80 karakter.');
    const tgl = checkTgl(String(d.tgl || ''));
    const wa = normWa(d.wa);
    const pw = String(d.password || '');
    const pwErr = passwordError(pw);
    if (pwErr) fail(pwErr);
    if (pw !== String(d.password2 || '')) fail('Ulangi password harus sama persis.');

    const rows = await akunRows(env);
    if (rows.some(a => a.wa === wa)) fail('Nomor WhatsApp ini sudah terdaftar. Silakan masuk.');
    let max = 0;
    rows.forEach(a => { const m = /(\d+)$/.exec(a.no); if (m) max = Math.max(max, Number(m[1])); });
    const id = uuid().replace(/-/g, '').slice(0, 12).toUpperCase();
    const no = 'SPMB-' + CFG.TAHUN + '-' + ('0000' + (max + 1)).slice(-4);
    const salt = uuid();
    await appendRow(env, SH.AKUN, [id, no, nama, tgl, wa, CFG.LOKASI, lembaga, salt, await hashPw(env, pw, salt), 'BELUM_BAYAR', nowWita(), '']);
    const a = await findAkunById(env, id);
    return { ok: true, ticket: await makeToken(env, 'pay', id, 3600), akun: publicAkun(a), biaya: CFG.BIAYA };
  },

  async api_login(env, origin, [wa, password]) {
    let n;
    try { n = normWa(wa); } catch (e) { fail('Nomor WhatsApp atau password salah.'); }
    const key = 'F:' + n;
    const fails = env.KV ? Number(await env.KV.get(key) || 0) : 0;
    if (fails >= CFG.MAX_LOGIN_FAIL) fail('Terlalu banyak percobaan. Coba lagi dalam 15 menit.');
    let a = await findAkunByWa(env, n);
    const ok = a && safeEq(await hashPw(env, String(password || ''), a.salt), a.hash);
    if (!ok) {
      if (env.KV) await env.KV.put(key, String(fails + 1), { expirationTtl: 900 });
      fail('Nomor WhatsApp atau password salah.');
    }
    if (env.KV && fails) await env.KV.delete(key);
    if (a.status !== 'AKTIF') {
      try { await syncLatest(env, a); } catch (e) { await logError(env, 'api_login/sync', e, 'SYNC'); }
      a = await findAkunById(env, a.id);
    }
    if (a.status !== 'AKTIF') return { ok: true, needPayment: true, ticket: await makeToken(env, 'pay', a.id, 3600), akun: publicAkun(a), biaya: CFG.BIAYA };
    return { ok: true, token: await makeToken(env, 'auth', a.id, CFG.SESSION_TTL), akun: publicAkun(a) };
  },

  async api_me(env, origin, [token]) {
    const a = await readToken(env, token, ['auth']);
    if (a.status !== 'AKTIF') fail('Pembayaran belum selesai.');
    return { ok: true, akun: publicAkun(a) };
  },

  async api_logout() { return { ok: true }; },

  async api_createPayment(env, origin, [ticket]) {
    let a = await readToken(env, ticket, ['pay']);
    if (a.status === 'AKTIF') return { ok: true, paid: true };
    try { await syncLatest(env, a); } catch (e) { await logError(env, 'api_createPayment/sync', e, 'SYNC'); }
    a = await findAkunById(env, a.id);
    if (a.status === 'AKTIF') return { ok: true, paid: true };
    const last = await latestOrder(env, a.id, 'PENDING');
    if (last && last.url && (Date.now() - parseTs(last.dibuat)) < (CFG.PAY_DUE_MINUTES - 5) * 60000) {
      return { ok: true, paid: false, url: last.url, orderId: last.id, biaya: CFG.BIAYA };
    }
    if (last) await putRow(env, SH.ORDER + '!D' + last.row, ['EXPIRED']);
    const o = await createDokuOrder(env, a, origin);
    return { ok: true, paid: false, url: o.url, orderId: o.inv, biaya: CFG.BIAYA };
  },

  async api_checkPayment(env, origin, [ticket]) {
    let a = await readToken(env, ticket, ['pay']);
    if (a.status !== 'AKTIF') { await syncLatest(env, a); a = await findAkunById(env, a.id); }
    return { ok: true, paid: a.status === 'AKTIF' };
  },

  async api_portal(env, origin, [token]) { return portal(env, await authAkun(env, token)); },

  async api_foto(env, origin, [token]) { return { ok: true, foto: await fotoVal(env, (await authAkun(env, token)).id) }; },

  async api_saveData(env, origin, [token, d]) {
    const a = await authAkun(env, token);
    const c = cleanData(d || {});
    const row = [a.id, a.no, a.nama].concat(DATA_KEYS.map(k => c[k] || ''), [nowWita()]);
    const r = await rowOf(env, SH.DATA, a.id);
    if (r) await putRow(env, SH.DATA + '!A' + r + ':' + colL(row.length) + r, row);
    else await appendRow(env, SH.DATA, row);
    return portal(env, a);
  },

  async api_saveFoto(env, origin, [token, img]) {
    const a = await authAkun(env, token);
    const s = String(img || '');
    if (!/^data:image\/jpeg;base64,[A-Za-z0-9+\/=]+$/.test(s) || s.length > 48000) fail('Foto tidak valid atau terlalu besar. Coba foto lain.');
    const r = await rowOf(env, SH.FOTO, a.id);
    const row = [a.id, s, nowWita()];
    if (r) await putRow(env, SH.FOTO + '!A' + r + ':C' + r, row);
    else await appendRow(env, SH.FOTO, row);
    const p = await portal(env, a);
    p.foto = s; p.hasFoto = true;
    return p;
  }
};

/* ============================== entry ============================== */
const json = (o, status) => new Response(JSON.stringify(o), { status: status || 200, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });

export async function onRequest({ request, env, params }) {
  const name = Array.isArray(params.path) ? params.path.join('/') : String(params.path || '');
  const origin = new URL(request.url).origin;
  if (request.method !== 'POST') return json({ ok: false, error: 'Method tidak didukung.' }, 405);

  // Notifikasi pembayaran DOKU. Isi body tidak dipercaya, status dicek ulang ke API DOKU.
  if (name === 'doku-notify') {
    try {
      await ready(env);
      const raw = await request.text();
      const data = JSON.parse(raw);
      const inv = data && data.order && data.order.invoice_number;
      if (inv) await syncOrder(env, String(inv), raw);
    } catch (e) { await logError(env, 'doku-notify', e, 'CALLBACK'); }
    return new Response('OK');
  }

  const fn = API['api_' + name.replace(/^api_/, '')];
  if (!fn) return json({ ok: false, error: 'Endpoint tidak ditemukan.' }, 404);
  try {
    await ready(env);
    let args = [];
    try { args = await request.json(); } catch (e) { /* kosong */ }
    if (!Array.isArray(args)) args = [];
    return json(await fn(env, origin, args));
  } catch (e) {
    if (e instanceof UserErr && !e.cfg) return json({ ok: false, error: e.message });
    const ref = uuid().slice(0, 6).toUpperCase();
    await logError(env, name, e, ref);
    if (e && e.cfg) return json({ ok: false, error: e.message + ' (kode ' + ref + ')' });
    const dbg = env.DEBUG === 'true';
    return json({ ok: false, error: 'Terjadi kesalahan di server (kode ' + ref + '). ' + (dbg ? String((e && e.message) || e) : 'Coba lagi sebentar atau hubungi panitia.') });
  }
}
