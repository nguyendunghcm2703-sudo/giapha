(function () {
  'use strict';
  var L = window.Lunar;
  // build.js thay chuỗi này khi deploy; chạy trực tiếp từ src/ thì hiện "dev"
  var APP_VERSION = '__APP_VERSION__';
  if (APP_VERSION.indexOf('__') === 0) APP_VERSION = 'dev';

  /* ---------- Hằng số & tiện ích ---------- */
  var KEY_CACHE = 'gp_cache_v2', KEY_COL = 'gp_col_v1', LEGACY_CACHE = 'gp_cache_v1';
  var cacheWriteSeq = 0;
  var DOW = ['Chủ nhật', 'Thứ hai', 'Thứ ba', 'Thứ tư', 'Thứ năm', 'Thứ sáu', 'Thứ bảy'];
  var LOTUS = '<svg viewBox="0 0 16 24" aria-hidden="true"><path d="M8 1.2c2.1 2.3 2.9 3.7 2.9 5a2.9 2.9 0 0 1-5.8 0c0-1.3.8-2.7 2.9-5z" fill="#FF9F1C"/><path d="M8 4c1 1.2 1.5 2 1.5 2.7a1.5 1.5 0 0 1-3 0C6.5 6 7 5.2 8 4z" fill="#FFE27A"/><rect x="7.35" y="9.2" width="1.3" height="2.4" rx=".6" fill="#4a2a14"/><rect x="3.3" y="11.4" width="9.4" height="10.2" rx="1.5" fill="#B3262B"/><rect x="4.6" y="12" width="1.6" height="9" rx=".8" fill="#E0545A" opacity=".75"/><rect x="3.3" y="14.4" width="9.4" height="1.3" fill="#F2D685"/><rect x="3.3" y="18.2" width="9.4" height="1.3" fill="#F2D685"/><rect x="1.8" y="21.2" width="12.4" height="2.2" rx=".9" fill="#D9A93B"/></svg>';

  var $ = function (s, el) { return (el || document).querySelector(s); };
  var pad = function (n) { return (n < 10 ? '0' : '') + n; };
  var esc = function (s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  };
  var LS = {
    get: function (k, def) { try { var v = localStorage.getItem(k); return v ? JSON.parse(v) : def; } catch (e) { return def; } },
    set: function (k, v) { try { localStorage.setItem(k, JSON.stringify(v)); return true; } catch (e) { return false; } },
    del: function (k) { try { localStorage.removeItem(k); } catch (e) {} }
  };
  var uid = function () { return Date.now().toString(36) + Math.random().toString(36).slice(2, 6); };
  var emptyTree = function () { return { roots: [], people: [] }; };

  // Luôn tính theo giờ Việt Nam (UTC+7)
  function vnToday() {
    var t = new Date(Date.now() + 7 * 3600 * 1000);
    return { y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() };
  }
  function fold(s) { return String(s).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/đ/g, 'd'); }

  var state = {
    tab: 'tree', today: vnToday(),
    tree: emptyTree(), version: 0, loaded: false, locked: false, offline: false,
    viewPw: null, edit: false, editPw: null,
    dirty: false, saving: false, rev: 0,
    tsel: null, troot: null, collapsed: {}, installEvt: null
  };
  var dlg = $('#dlg');

  /* ---------- Lịch âm: ngày giỗ = trước ngày mất 1 ngày ---------- */
  function resolveLunar(d, m, ly, leap) {
    var r = null;
    if (leap) r = L.lunarToSolar(d, m, ly, true);
    if (!r) r = L.lunarToSolar(d, m, ly, false);
    if (!r) return d > 29 ? resolveLunar(d - 1, m, ly, leap) : null;
    var b = L.solarToLunar(r.d, r.m, r.y);
    if (b.m !== m || b.d !== d) return d > 29 ? resolveLunar(d - 1, m, ly, leap) : null; // tháng thiếu: lùi về 29
    return r;
  }
  function deathLunar(p) {
    var dd = p.dead && p.death; if (!dd) return null;
    return { d: dd.d || null, m: dd.m || null, y: dd.y || null, leap: !!dd.leap, tho: dd.tho || null, duong: dd.duong || null, gd: dd.gd || null, gm: dd.gm || null, gleap: !!dd.gleap };
  }
  // Lần giỗ gần nhất (từ hôm nay trở đi): { date (dương), dd (số ngày còn lại), n (giỗ lần thứ n) }
  function gioNext(dl, from) {
    var ly0 = L.solarToLunar(from.d, from.m, from.y).y, best = null;
    for (var ly = Math.max(ly0 - 1, dl.y ? dl.y + 1 : 0); ly <= ly0 + 2; ly++) {
      var own = !!(dl.gd && dl.gm); // có ngày giỗ riêng thì dùng đúng ngày đó, không tự suy từ ngày mất
      var r = own ? resolveLunar(dl.gd, dl.gm, ly, dl.gleap) : (dl.d ? resolveLunar(dl.d, dl.m, ly, dl.leap) : null); if (!r) continue;
      var g = own ? r : L.addDays(r, -1), dd = L.diff(from, g);
      if (dd >= 0 && (!best || dd < best.dd)) best = { date: g, dd: dd, n: dl.y ? ly - dl.y : null };
    }
    return best;
  }
  function lunarOf(date) { return L.solarToLunar(date.d, date.m, date.y); }
  function lunTxt(l) { return l.d + '/' + l.m + (l.leap ? ' nhuận' : '') + ' âm'; }

  /* ---------- Dữ liệu cây ---------- */
  function personById(id) { var a = state.tree.people; for (var i = 0; i < a.length; i++) if (a[i].id === id) return a[i]; return null; }
  function rootById(id) { return state.tree.roots.filter(function (r) { return r.id === id; })[0] || null; }
  function headOf(p) { return p.isSpouse && p.spouse ? (personById(p.spouse) || p) : p; }
  function childrenOf(hid) { return state.tree.people.filter(function (x) { return x.parent === hid && !x.isSpouse; }); }
  function rootDepth(p) {
    var h = headOf(p), depth = 0, guard = 0;
    while (h.parent && guard++ < 80) { var up = personById(h.parent); if (!up) break; h = headOf(up); depth++; }
    var r = state.tree.roots.filter(function (x) { return x.personId === h.id; })[0] || null;
    return { root: r, depth: depth };
  }
  function genOf(p) { var rd = rootDepth(p); return rd.root ? rd.root.gen + rd.depth : null; }
  function descOf(root, gen) {
    var a = [root.clan, root.branch].filter(Boolean).join(' ');
    return (a ? a + ' · ' : '') + 'đời thứ ' + gen;
  }
  function collect(hid, out, seen) {
    seen = seen || {};
    if (seen[hid]) return out; seen[hid] = 1;
    var h = personById(hid); if (!h) return out;
    out.push(h.id); if (h.spouse) out.push(h.spouse);
    childrenOf(hid).forEach(function (c) { collect(c.id, out, seen); });
    return out;
  }
  // duyệt các "đầu" (người không phải vợ/chồng nhập vào) của một nhánh
  function walk(hid, fn, depth, seen) {
    seen = seen || {}; depth = depth || 0;
    if (seen[hid]) return; seen[hid] = 1;
    var h = personById(hid); if (!h) return;
    fn(h, depth);
    childrenOf(hid).forEach(function (c) { walk(c.id, fn, depth + 1, seen); });
  }

  function sanitizeTree(t) {
    if (!t || !Array.isArray(t.people) || !Array.isArray(t.roots)) return null;
    var int = function (v, a, b) { var n = parseInt(v, 10); return n >= a && n <= b ? n : null; };
    var str = function (v, n) { return typeof v === 'string' ? v.trim().slice(0, n) : ''; };
    var people = t.people.slice(0, 5000).map(function (x) {
      if (!x || typeof x.id !== 'string' || x.id.length > 60 || !str(x.name, 60)) return null;
      var death = null;
      if (x.dead && !(x.death && int(x.death.d, 1, 31) && int(x.death.m, 1, 12))) { // đã mất nhưng chưa biết ngày mất
        var d0 = x.death || {};
        death = { d: null, m: null, y: int(d0.y, 1000, 2199), leap: false };
      }
      if (x.dead && x.death && int(x.death.d, 1, 31) && int(x.death.m, 1, 12)) {
        var dd = x.death, d = int(dd.d, 1, 31), m = int(dd.m, 1, 12), y = int(dd.y, 1000, 2199);
        if (dd.cal === 'solar') { // dữ liệu cũ nhập ngày mất theo dương lịch: đổi sang âm lịch
          var Y = y || state.today.y;
          if (d <= L.daysInMonth(m, Y)) { var l = L.solarToLunar(d, m, Y); death = { d: l.d, m: l.m, y: y ? l.y : null, leap: !!l.leap }; }
        } else death = { d: d, m: m, y: y, leap: !!dd.leap };
      }
      if (death) { // ngày giỗ riêng (tuỳ chọn): gia đình giỗ khác ngày liền trước ngày mất
        var src = x.death || {}, gd = int(src.gd, 1, 30), gm = int(src.gm, 1, 12);
        death.tho = int(src.tho, 1, 130); death.duong = int(src.duong, 1, 130); // tuổi thọ giữ cả khi chưa biết ngày mất
        if (gd && gm) { death.gd = gd; death.gm = gm; death.gleap = !!src.gleap; }
      }
      return {
        id: x.id, name: str(x.name, 60), sex: x.sex === 'f' ? 'f' : 'm', note: str(x.note, 60),
        bd: int(x.bd, 1, 31), bm: int(x.bm, 1, 12), by: int(x.by, 1000, 2199),
        dead: !!death, death: death,
        spouse: typeof x.spouse === 'string' ? x.spouse : null, isSpouse: !!x.isSpouse,
        parent: typeof x.parent === 'string' ? x.parent : null
      };
    }).filter(Boolean);
    var roots = t.roots.slice(0, 200).map(function (r) {
      if (!r || typeof r.id !== 'string' || typeof r.personId !== 'string') return null;
      return { id: r.id, name: str(r.name, 30) || 'Nhánh', clan: str(r.clan, 30), branch: str(r.branch, 30), desc: str(r.desc, 200), gen: int(r.gen, 1, 99) || 1, personId: r.personId };
    }).filter(Boolean);
    return { roots: roots, people: people };
  }

  /* ---------- Đồng bộ với máy chủ (Cloudflare Worker + KV) ---------- */
  function api(method, path, pw, body) {
    var o = { method: method, cache: 'no-store', headers: { 'X-Password': encodeURIComponent(pw || '') } };
    if (body) { o.headers['Content-Type'] = 'application/json'; o.body = JSON.stringify(body); }
    return fetch(path, o).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (d) { return { status: r.status, data: d || {} }; });
    });
  }
  function errText(r) {
    if (r.status === 401) return 'Sai mật khẩu.';
    if (r.status === 429) return 'Nhập sai quá nhiều lần. Hãy thử lại sau khoảng 10 phút.';
    if (r.status === 503) return 'Máy chủ chưa được cấu hình mật khẩu hoặc kho lưu trữ (xem README).';
    return 'Máy chủ gặp lỗi (' + r.status + '). Hãy thử lại.';
  }
  function bytesToB64(bytes) {
    var binary = '';
    for (var i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  }
  function b64ToBytes(value) {
    var binary = atob(value), bytes = new Uint8Array(binary.length);
    for (var i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
    return bytes;
  }
  function cacheKey(password, salt) {
    return crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveKey'])
      .then(function (key) {
        return crypto.subtle.deriveKey({ name: 'PBKDF2', salt: salt, iterations: 180000, hash: 'SHA-256' },
          key, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
      });
  }
  function saveCache() {
    var password = state.viewPw || state.editPw;
    if (!password || !window.crypto || !crypto.subtle) return Promise.resolve(false);
    var seq = ++cacheWriteSeq, salt = crypto.getRandomValues(new Uint8Array(16));
    var iv = crypto.getRandomValues(new Uint8Array(12));
    return cacheKey(password, salt).then(function (key) {
      var plain = new TextEncoder().encode(JSON.stringify({ version: state.version, tree: state.tree }));
      return crypto.subtle.encrypt({ name: 'AES-GCM', iv: iv }, key, plain);
    }).then(function (cipher) {
      if (seq !== cacheWriteSeq) return false;
      return LS.set(KEY_CACHE, { v: 2, salt: bytesToB64(salt), iv: bytesToB64(iv), data: bytesToB64(new Uint8Array(cipher)) });
    }).catch(function () { return false; });
  }
  function loadCache(password) {
    var cached = LS.get(KEY_CACHE, null);
    if (!cached || cached.v !== 2 || !cached.salt || !cached.iv || !cached.data || !window.crypto || !crypto.subtle) return Promise.resolve(null);
    try {
      var salt = b64ToBytes(cached.salt), iv = b64ToBytes(cached.iv), data = b64ToBytes(cached.data);
      return cacheKey(password, salt).then(function (key) {
        return crypto.subtle.decrypt({ name: 'AES-GCM', iv: iv }, key, data);
      }).then(function (plain) {
        var value = JSON.parse(new TextDecoder().decode(plain)), tree = value && sanitizeTree(value.tree);
        return tree ? { version: Number.isInteger(value.version) ? value.version : 0, tree: tree } : null;
      }).catch(function () { return null; });
    } catch (e) { return Promise.resolve(null); }
  }

  function applyServer(data) {
    var t = sanitizeTree(data.tree) || emptyTree();
    state.tree = t; state.version = data.version || 0; state.loaded = true; state.offline = false;
    if (state.tsel && !personById(state.tsel)) state.tsel = null;
    if (!rootById(state.troot)) state.troot = t.roots.length ? t.roots[0].id : null;
    if (!state.seeded) seedCollapse();
    saveCache();
  }
  // mỗi lần mở app: mỗi nhánh chỉ hiện 3 đời (gốc, con, cháu); từ đời thứ 4 trở xuống thu gọn
  function seedCollapse() {
    var col = {};
    state.tree.roots.forEach(function (r) { walk(r.personId, function (h, depth) { if (depth >= 2 && childrenOf(h.id).length) col[h.id] = 1; }); });
    state.collapsed = col; state.seeded = true;
  }

  function refresh(manual) {
    var pw = state.viewPw || state.editPw;
    if (!pw) {
      if (manual) askPw('Nhập mật khẩu để cập nhật', 'Mật khẩu xem hoặc mật khẩu sửa.', function (p) { return fetchTree(p, true); });
      return;
    }
    if (state.dirty) { if (manual) toast('Còn thay đổi chưa lưu, hãy lưu trước.'); return; }
    fetchTree(pw, manual).then(function (msg) { if (msg && manual) toast(msg); });
  }
  // trả về Promise<null | thông báo lỗi>
  function fetchTree(pw, manual) {
    return api('GET', '/api/tree' + (state.loaded ? '?v=' + state.version : ''), pw).then(function (r) {
      if (r.status === 200) {
        state.locked = false; state.offline = false;
        if (!state.viewPw) state.viewPw = pw;
        
        if (r.data.unchanged) { if (manual) toast('Đã là bản mới nhất'); }
        else { applyServer(r.data); if (manual) toast('Đã cập nhật'); }
        render();
        return null;
      }
      if (r.status === 401 && !manual) { lockOut(); return null; }
      return errText(r);
    }).catch(function () {
      state.offline = true; updateStatus();
      return state.loaded ? 'Không có mạng. Đang dùng bản đã lưu trên máy.' : 'Không kết nối được máy chủ.';
    });
  }
  function lockOut() {
    state.viewPw = null; state.edit = false; state.editPw = null;
    state.locked = true; render();
  }

  // Không ghi thay đổi chưa được máy chủ xác nhận vào cache offline.
  // Nếu tab đóng khi chưa lưu, cache vẫn giữ bản đồng bộ gần nhất thay vì giả làm bản mới nhất.
  function persistTree() { state.rev++; state.dirty = true; push(); }
  function push() {
    if (!state.edit || !state.editPw || !state.dirty) return;
    if (state.saving) return;
    state.saving = true; updateStatus();
    var rev = state.rev;
    api('PUT', '/api/tree', state.editPw, { base: state.version, tree: state.tree }).then(function (r) {
      state.saving = false;
      if (r.status === 200) {
        state.version = r.data.version; state.offline = false;
        state.dirty = state.rev !== rev;
        if (state.dirty) push();
        else saveCache(); // chỉ cache bản đã được máy chủ xác nhận
        return;
      }
      if (r.status === 409) {
        if (state.rev !== rev) {
          // Có chỉnh sửa mới hơn phát sinh trong lúc request đang chờ.
          // Giữ nguyên bản local để người dùng có thể xuất và đối chiếu; không tự ghi đè bản remote.
          state.version = r.data.version;
          state.edit = false; state.editPw = null; state.dirty = true;
          toast('Có xung đột đồng bộ và còn thay đổi mới trên máy này. Hãy xuất file gia phả để giữ lại trước khi tải bản mới nhất.');
        } else {
          applyServer(r.data); state.dirty = false; state.tsel = null;
          toast('Gia phả vừa được cập nhật ở nơi khác. Đã tải bản mới nhất, hãy làm lại thay đổi vừa rồi.');
        }
        render(); return;
      }
      if (r.status === 401 || r.status === 403) {
        // Không xoá cờ dirty: dữ liệu chưa được máy chủ xác nhận vẫn còn trong bộ nhớ hiện tại.
        // Tắt quyền sửa nhưng giữ dữ liệu để người dùng xuất file trước khi tải lại.
        state.edit = false; state.editPw = null;
        toast('Mật khẩu sửa không còn hợp lệ. Thay đổi chưa lưu vẫn còn trên máy này; hãy xuất file gia phả trước khi tải lại.');
        render(); return;
      }
      toast(r.status === 413 ? 'Dữ liệu quá lớn, không lưu được.' : r.status === 429 ? errText(r) : 'Chưa lưu được lên máy chủ. Bấm “Chưa lưu” để thử lại.');
      updateStatus();
    }).catch(function () {
      state.saving = false; state.offline = true;
      toast('Chưa lưu lên máy chủ (không có mạng). Bấm “Chưa lưu” để lưu lại.');
      updateStatus();
    });
  }
  function updateStatus() {
    var b = $('#bstat'); if (!b) return;
    var t = '', c = 'bstat';
    if (state.edit && state.saving) { t = 'Đang lưu…'; c += ' edit'; }
    else if (state.edit && state.dirty) { t = 'Chưa lưu ↻'; c += ' warn'; }
    else if (state.edit) { t = 'Đang sửa'; c += ' edit'; }
    else if (state.dirty) { t = 'Có thay đổi chưa lưu — hãy xuất file'; c += ' warn'; }
    else if (state.offline) { t = 'Bản đã lưu trên máy'; c += ' warn'; }
    else if (state.loaded) t = 'Chỉ xem';
    b.textContent = state.locked ? '' : t; b.className = c;
  }

  /* ---------- Bố cục cây ---------- */
  var FW = 120, FP = 3, SG = 14, LG = 56, PAD = 20;
  var tv = { k: 1, sx: 0, sy: 0 }, tvFit = true, tvManual = false, tvDev = null, tvStates = {}, tvLast = null, tvRO = null, tvRaf = 0, tsize = null, tpos = {}, pendingCenter = null;
  var pctx = null, dctx = null, rctx = null, pDeadFlag = false, pwCb = null;

  function frameRows(h) {
    var sp = h.spouse ? personById(h.spouse) : null;
    if (!sp) return [h];
    return [h, sp]; // người ruột thịt (thuộc dòng họ) ở trên, vợ/chồng nhập vào ở dưới
  }
  var mctx = null, TREE_FONT = '"GP Serif", Georgia, "Times New Roman", serif';
  function wrapLines(text, maxW, px) {
    if (!mctx) mctx = document.createElement('canvas').getContext('2d');
    mctx.font = '700 ' + px + 'px ' + TREE_FONT;
    var words = String(text).split(/\s+/).filter(Boolean), lines = [], cur = '';
    words.forEach(function (w) {
      var t = cur ? cur + ' ' + w : w;
      if (cur && mctx.measureText(t).width * 1.04 > maxW) { lines.push(cur); cur = w; } else cur = t;
    });
    if (cur) lines.push(cur);
    return lines.length ? lines : [''];
  }
  function yearsOf(p) {
    if (p.dead) { var dy = p.death && p.death.y; return p.by || dy ? (p.by || '?') + ' – ' + (dy || '?') : ''; }
    return p.by ? String(p.by) : '';
  }
  // đo tên để hiện đủ: xuống dòng, quá 3 dòng thì giảm cỡ chữ
  function rowInfo(p, solo) {
    var maxW = FW - 24 - (p.dead ? 14 : 0) - (solo ? 8 : 0), fs = 10.5, lines = wrapLines(p.name, maxW, fs);
    if (lines.length > 3) { fs = 9; lines = wrapLines(p.name, maxW, fs); }
    var lh = Math.round(fs * 1.15), yr = yearsOf(p) ? 13 : 0;
    return { p: p, lines: lines, fs: fs, lh: lh, h: 8 + lines.length * lh + yr };
  }
  function layoutTree(head) {
    var items = [], lines = [], seen = {}, maxH = [];
    function build(h, depth) {
      seen[h.id] = 1;
      var ps = frameRows(h), rows = ps.map(function (q) { return rowInfo(q, ps.length === 1); });
      var fh = rows.reduce(function (a, r) { return a + r.h; }, FP);
      maxH[depth] = Math.max(maxH[depth] || 0, fh);
      var all = childrenOf(h.id).filter(function (c) { return !seen[c.id]; });
      var col = !!state.collapsed[h.id] && all.length > 0;
      var kids = col ? [] : all.map(function (c) { return build(c, depth + 1); });
      var kw = kids.reduce(function (a, k) { return a + k.w; }, 0) + Math.max(0, kids.length - 1) * SG;
      return { h: h, rows: rows, fh: fh, kids: kids, kw: kw, w: Math.max(FW, kw), nAll: all.length, col: col, hidden: col ? collect(h.id, []).length - ps.length : 0 };
    }
    var root = build(head, 0), ys = [PAD];
    for (var d = 1; d < maxH.length; d++) ys[d] = ys[d - 1] + maxH[d - 1] + LG;
    tpos = {};
    function place(n, left, depth) {
      var y = ys[depth], cx = left + n.w / 2;
      n.cx = cx; n.y = y;
      items.push({ rows: n.rows, x: cx - FW / 2, y: y, cx: cx, fh: n.fh, hid: n.h.id, nAll: n.nAll, col: n.col, hidden: n.hidden });
      tpos[n.h.id] = { cx: cx, y: y };
      if (n.kids.length) {
        var cur = cx - n.kw / 2, ym = y + maxH[depth] + LG / 2;
        n.kids.forEach(function (k) { place(k, cur, depth + 1); cur += k.w + SG; });
        lines.push([cx, y + n.fh, cx, ym]);
        lines.push([Math.min(cx, n.kids[0].cx), ym, Math.max(cx, n.kids[n.kids.length - 1].cx), ym]);
        n.kids.forEach(function (k) { lines.push([k.cx, ym, k.cx, k.y]); });
      }
    }
    place(root, PAD, 0);
    var total = 2 * PAD + 8 + (maxH.length - 1) * LG; maxH.forEach(function (v) { total += v; });
    return { items: items, lines: lines, w: root.w + 2 * PAD, h: total };
  }

  function ageTxt(dl) {
    var a = [];
    if (dl && dl.tho) a.push('thọ ' + dl.tho + ' tuổi');
    if (dl && dl.duong) a.push('hưởng dương ' + dl.duong + ' tuổi');
    return a.join(', ');
  }
  function personInfo(p) {
    var a = [];
    if (p.note) a.push(p.note);
    if (p.by) a.push('sinh ' + (p.bd && p.bm ? p.bd + '/' + p.bm + '/' : '') + p.by);
    var dl = deathLunar(p);
    if (dl) {
      var ag = ageTxt(dl); if (ag) a.push(ag);
      if (!dl.d) a.push('đã mất' + (dl.y ? ' năm ' + dl.y : '') + ', chưa rõ ngày');
      else {
        a.push('mất ' + lunTxt(dl) + (dl.y ? ' ' + dl.y : ''));
      }
    }
    return a.join(' · ');
  }

  function maxGenOf(root) { var m = root.gen; walk(root.personId, function (h, d) { m = Math.max(m, root.gen + d); }); return m; }

  function renderTree() {
    var T = state.tree, cur = rootById(state.troot) || T.roots[0] || null;
    var top = ($('.appbar') || { offsetHeight: 56 }).offsetHeight;
    var html = '<div class="tree-screen" style="top:' + top + 'px">';
    if (!cur || !personById(cur.personId)) {
      var msg;
      if (!state.loaded) msg = '<p class="note" style="margin:0">Đang tải gia phả…</p>' + (state.offline ? '<p class="note">Chưa kết nối được máy chủ và chưa có bản lưu trên máy này.</p>' : '');
      else if (state.edit) msg = '<p class="note" style="margin:0 0 12px">Chưa có gia phả. Bắt đầu từ người đời đầu tiên mà bạn muốn ghi, rồi thêm vợ/chồng và con cháu.</p><button class="btn primary block" data-act="tAddRoot">＋ Thêm gốc</button>';
      else msg = '<p class="note" style="margin:0">Chưa có gia phả. Vào Cài đặt, bật chế độ sửa (cần mật khẩu sửa) để tạo.</p>';
      $('#view').innerHTML = html + '<div class="tree-empty"><section class="card"><h2>Gia phả</h2>' + msg + '</section></div></div>';
      tsize = null; return;
    }
    state.troot = cur.id;
    var sel = state.tsel ? personById(state.tsel) : null;
    if (sel && (!rootDepth(sel).root || rootDepth(sel).root.id !== cur.id)) { sel = null; state.tsel = null; }
    var lay = layoutTree(personById(cur.personId));
    tsize = { w: lay.w, h: lay.h };
    var mg = maxGenOf(cur), lv = '';
    for (var g = cur.gen + 3; g < mg; g++) lv += '<option value="' + g + '">Đến đời ' + g + '</option>';

    html += '<div class="tree-top">' + T.roots.map(function (r) {
      return '<button class="fchip" data-act="tBranch" data-id="' + esc(r.id) + '" aria-pressed="' + (r.id === cur.id) + '">' + esc(r.name) + '</button>';
    }).join('') + (state.edit ? '<button class="fchip add" data-act="tAddRoot">＋ Thêm gốc</button>' : '') + '</div>';
    if (cur.desc || state.edit) html += '<div class="tree-desc"><span>' + esc(cur.desc || '') + '</span>' + (state.edit ? '<button class="linkbtn" data-act="tEditRoot">Sửa nhánh</button>' : '') + '</div>';
    html += '<div class="tree-tools"><div class="sbox"><input type="search" id="tq" placeholder="Tìm tên…" autocomplete="off" autocapitalize="off" spellcheck="false" aria-label="Tìm tên"><div class="sres" id="sres" hidden></div></div>' +
      '<select id="lvl" aria-label="Mức hiển thị"><option value="">Hiển thị</option><option value="all">Mở hết</option><option value="def">Mặc định (3 đời)</option><option value="min">Thu gọn</option>' + lv + '</select></div>';

    html += '<div class="tree-stage"><div class="tree-vp" id="tvp"><div class="tree-sizer" id="tsizer"><div class="tree-world" id="tworld" style="width:' + lay.w + 'px;height:' + lay.h + 'px">' +
      '<svg width="' + lay.w + '" height="' + lay.h + '" aria-hidden="true">' + lay.lines.map(function (l) {
        return '<line x1="' + l[0] + '" y1="' + l[1] + '" x2="' + l[2] + '" y2="' + l[3] + '"/>';
      }).join('') + '</svg>' + lay.items.map(function (it) {
        var s = '<div class="pf" style="left:' + it.x + 'px;top:' + it.y + 'px">' + it.rows.map(function (r) {
          var p = r.p;
          return '<div class="pr ' + p.sex + (it.rows.length === 1 ? ' solo' : '') + (p.dead ? ' dead' : '') + (sel && sel.id === p.id ? ' sel' : '') + '" data-pid="' + esc(p.id) + '" style="height:' + r.h + 'px">' +
            '<b style="font-size:' + r.fs + 'px;line-height:' + r.lh + 'px">' + r.lines.map(esc).join('<br>') + '</b>' + (yearsOf(p) ? '<i>' + esc(yearsOf(p)) + '</i>' : '') + (p.dead ? '<span class="pl">' + LOTUS + '</span>' : '') + '</div>';
        }).join('') + '</div>';
        if (it.nAll) s += '<div class="tog' + (it.col ? ' closed' : '') + '" data-tog="' + esc(it.hid) + '" style="left:' + it.cx + 'px;top:' + (it.y + it.fh + 2) + 'px" role="button" aria-label="' + (it.col ? 'Mở rộng' : 'Thu gọn') + '">' + (it.col ? '+' + it.hidden : '−') + '</div>';
        return s;
      }).join('') + '</div></div></div>';
    html += '<div class="tree-fabs"><button data-act="tZoomIn" aria-label="Phóng to">＋</button><button data-act="tZoomOut" aria-label="Thu nhỏ">−</button><button data-act="tFit" aria-label="Vừa khung">⤢</button></div></div>';
    if (!sel) html += '<div class="tree-hint">Vuốt để xem tiếp · Chụm hai ngón để phóng to · Chạm vào một người · Chạm vòng tròn dưới khung để thu gọn / mở rộng</div>';
    else {
      html += '<div class="tree-bar"><div class="tb-name">' + esc(sel.name) + (sel.dead ? '<span class="pl">' + LOTUS + '</span>' : '') + '</div>' +
        '<div class="tb-sub">' + esc(personInfo(sel) || '—') + '</div>' +
        (state.edit ? '<div class="tb-btns"><button data-act="tEdit">Sửa</button>' +
        '<button data-act="tSpouse"' + (sel.spouse ? ' disabled' : '') + '>＋ Vợ/chồng</button><button data-act="tChild">＋ Con</button><button data-act="tDeath" class="tb-quiet">' + (sel.dead ? 'Sửa ngày mất' : 'Ngày mất') + '</button></div>' : '') + '</div>';
    }
    html += '</div>';
    $('#view').innerHTML = html;
    if (pendingCenter) { centerOn(pendingCenter); pendingCenter = null; tvFit = false; }
    else if (tvFit) { autoFit(); tvFit = false; tvManual = false; }
    else if (tvDev && tvDev !== devClass()) switchClass();
    else applyTv();
    bindTree();
  }

  // Khung cây là vùng cuộn thật (vuốt / lăn chuột). Cây nằm trong "sizer" có kích thước = kích thước cây × tỉ lệ.
  function setK(k) {
    tv.k = k;
    var s = $('#tsizer'), w = $('#tworld'); if (!s || !w || !tsize) return;
    s.style.width = Math.round(tsize.w * k) + 'px'; s.style.height = Math.round(tsize.h * k) + 'px';
    w.style.transform = 'scale(' + k + ')';
    var vp = $('#tvp'); // cây thấp hơn khung thì căn giữa theo chiều dọc
    if (vp) s.style.marginTop = Math.max(0, Math.round((vp.clientHeight - tsize.h * k) / 2)) + 'px';
  }
  function saveScroll() { var vp = $('#tvp'); if (vp) { tv.sx = vp.scrollLeft; tv.sy = vp.scrollTop; } }
  function applyTv() {
    var vp = $('#tvp'); if (!vp) return;
    setK(tv.k); vp.scrollLeft = tv.sx; vp.scrollTop = tv.sy; saveScroll();
  }
  // Auto Fit: tính theo khung nhìn thực tế và kích thước cả cây đang hiển thị (sau thu gọn / mở rộng).
  // Cây nhỏ thì phóng to (tối đa 1.6 điện thoại/tablet, 2.0 máy tính); cây rộng thì thu nhỏ nhưng không quá mức đọc được.
  var TV_LIM = { m: [0.75, 1.6], t: [0.7, 1.6], d: [0.6, 2.0] };
  function devClass() { var w = window.innerWidth; return w < 600 ? 'm' : w < 1024 ? 't' : 'd'; }
  function autoFit() {
    var vp = $('#tvp'), s = $('#tsizer'); if (!vp || !s || !tsize) return;
    var vw = vp.clientWidth, vh = vp.clientHeight; if (!vw || !vh) return;
    var pad = 16, L = TV_LIM[devClass()];
    var k = Math.min((vw - 2 * pad) / Math.max(tsize.w, 1), (vh - 2 * pad) / Math.max(tsize.h, 1));
    k = Math.min(L[1], Math.max(L[0], isFinite(k) ? k : 1));
    setK(k);
    var root = rootById(state.troot), rp = root && tpos[root.personId];
    vp.scrollLeft = rp && s.offsetWidth > vw ? Math.max(0, rp.cx * k - vw / 2) : 0; // cây rộng: đưa tổ tiên gốc vào giữa
    vp.scrollTop = 0; saveScroll();
    tvDev = devClass(); tvLast = { w: vw, h: vh };
  }
  function fitAuto() { tvManual = false; autoFit(); }
  // đổi nhóm màn hình (xoay, đổi cỡ cửa sổ): dùng trạng thái riêng của nhóm đích, chưa có thì Auto Fit
  function switchClass() {
    var vp = $('#tvp'); if (!vp) return;
    tvStates[tvDev] = tvManual ? { k: tv.k, sx: tv.sx, sy: tv.sy } : null;
    var dev = devClass(), st = tvStates[dev];
    tvDev = dev;
    if (st) { tvManual = true; setK(st.k); vp.scrollLeft = st.sx; vp.scrollTop = st.sy; saveScroll(); tvLast = { w: vp.clientWidth, h: vp.clientHeight }; }
    else { tvManual = false; autoFit(); }
  }
  function onTvResize() {
    var vp = $('#tvp'); if (!vp) return;
    var w = vp.clientWidth, h = vp.clientHeight;
    if (tvLast && tvLast.w === w && tvLast.h === h) return;
    if (tvDev && tvDev !== devClass()) { switchClass(); return; }
    if (!tvManual) autoFit(); else { setK(tv.k); tvLast = { w: w, h: h }; }
  }
  function worldAt(ax, ay) {
    var vp = $('#tvp'), s = $('#tsizer');
    return { x: (vp.scrollLeft + ax - s.offsetLeft) / tv.k, y: (vp.scrollTop + ay - s.offsetTop) / tv.k };
  }
  // đổi tỉ lệ nhưng giữ điểm (wx, wy) của cây ở đúng chỗ (ax, ay) trên màn hình
  function zoomTo(k, ax, ay, wx, wy) {
    var vp = $('#tvp'), s = $('#tsizer'); if (!vp || !s) return;
    tvManual = true;
    setK(Math.max(0.3, Math.min(3, k)));
    vp.scrollLeft = s.offsetLeft + wx * tv.k - ax; vp.scrollTop = s.offsetTop + wy * tv.k - ay; saveScroll();
  }
  function zoomBy(f) {
    var vp = $('#tvp'); if (!vp) return;
    var ax = vp.clientWidth / 2, ay = vp.clientHeight / 2, w = worldAt(ax, ay);
    zoomTo(tv.k * f, ax, ay, w.x, w.y);
  }
  function centerOn(pid) {
    var vp = $('#tvp'), s = $('#tsizer'); if (!vp || !s) return;
    var els = document.querySelectorAll('[data-pid]'), el = null;
    for (var i = 0; i < els.length; i++) if (els[i].dataset.pid === pid) { el = els[i]; break; }
    if (!el) return;
    var pf = el.parentNode, cx = pf.offsetLeft + FW / 2, cy = pf.offsetTop + pf.offsetHeight / 2;
    tvManual = true;
    setK(Math.max(tv.k, 0.8));
    vp.scrollLeft = s.offsetLeft + cx * tv.k - vp.clientWidth / 2; vp.scrollTop = s.offsetTop + cy * tv.k - vp.clientHeight / 2; saveScroll();
  }
  function nodeScreen(pos) {
    var vp = $('#tvp'), s = $('#tsizer'); if (!vp || !s || !pos) return null;
    return { x: s.offsetLeft + pos.cx * tv.k - vp.scrollLeft, y: s.offsetTop + pos.y * tv.k - vp.scrollTop };
  }

  function bindTree() {
    var vp = $('#tvp'); if (!vp) return;
    vp.addEventListener('scroll', saveScroll, { passive: true });
    if (tvRO) tvRO.disconnect();
    if (window.ResizeObserver) {
      tvRO = new ResizeObserver(function () { if (tvRaf) return; tvRaf = requestAnimationFrame(function () { tvRaf = 0; onTvResize(); }); });
      tvRO.observe(vp);
    }
    if (!tvLast) tvLast = { w: vp.clientWidth, h: vp.clientHeight };
    // chạm: chọn người / thu gọn (click không phát sinh khi người dùng đang vuốt cuộn)
    vp.addEventListener('click', function (e) {
      var tg = e.target.closest('[data-tog]');
      if (tg) { toggleNode(tg.dataset.tog); return; }
      var c = e.target.closest('[data-pid]');
      if (c) { state.tsel = c.dataset.pid; renderTree(); return; }
      if (state.tsel) { state.tsel = null; renderTree(); }
    });
    // máy tính: Ctrl + lăn chuột (hoặc chụm trên touchpad) để phóng to; lăn chuột thường là cuộn
    vp.addEventListener('wheel', function (e) {
      if (!(e.ctrlKey || e.metaKey)) return;
      e.preventDefault();
      var r = vp.getBoundingClientRect(), ax = e.clientX - r.left, ay = e.clientY - r.top, w = worldAt(ax, ay);
      zoomTo(tv.k * Math.exp(-e.deltaY * 0.01), ax, ay, w.x, w.y);
    }, { passive: false });
    // điện thoại: chụm hai ngón để phóng to (một ngón thì cuộn như bình thường)
    var p0 = null;
    var info = function (e) {
      var a = e.touches[0], b = e.touches[1], r = vp.getBoundingClientRect();
      return { d: Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY) || 1, mx: (a.clientX + b.clientX) / 2 - r.left, my: (a.clientY + b.clientY) / 2 - r.top };
    };
    vp.addEventListener('touchstart', function (e) {
      if (e.touches.length === 2) { var i = info(e), w = worldAt(i.mx, i.my); p0 = { d: i.d, k: tv.k, wx: w.x, wy: w.y }; } else p0 = null;
    }, { passive: true });
    vp.addEventListener('touchmove', function (e) {
      if (!p0 || e.touches.length !== 2) return;
      e.preventDefault();
      var i = info(e); zoomTo(p0.k * i.d / p0.d, i.mx, i.my, p0.wx, p0.wy);
    }, { passive: false });
    vp.addEventListener('touchend', function (e) { if (e.touches.length < 2) p0 = null; }, { passive: true });
  }

  /* --- thu gọn / mở rộng --- */
  function toggleNode(hid) {
    var before = nodeScreen(tpos[hid]);
    if (!tvManual) tvFit = true; // Auto: tính lại zoom và căn giữa theo các khung còn hiển thị
    if (state.collapsed[hid]) delete state.collapsed[hid];
    else {
      state.collapsed[hid] = 1;
      if (state.tsel) { var sub = collect(hid, []), self = frameRows(personById(hid)).map(function (p) { return p.id; }); if (sub.indexOf(state.tsel) >= 0 && self.indexOf(state.tsel) < 0) state.tsel = null; }
    }
    renderTree();
    // giữ nguyên vị trí khung vừa bấm trên màn hình
    var after = nodeScreen(tpos[hid]), vp = $('#tvp');
    if (tvManual && before && after && vp) { vp.scrollLeft += after.x - before.x; vp.scrollTop += after.y - before.y; saveScroll(); }
  }
  function applyLevel(v) {
    var root = rootById(state.troot); if (!root) return;
    walk(root.personId, function (h) { delete state.collapsed[h.id]; });
    if (v !== 'all') {
      var G = v === 'min' ? root.gen + 1 : v === 'def' ? root.gen + 2 : parseInt(v, 10);
      walk(root.personId, function (h, d) { if (root.gen + d >= G && childrenOf(h.id).length) state.collapsed[h.id] = 1; });
    }
    state.tsel = null; tvFit = true; renderTree();
  }
  // mở đường tới một người, chọn và đưa vào giữa màn hình
  function reveal(pid) {
    var p = personById(pid); if (!p) return;
    var h = headOf(p), guard = 0;
    while (h.parent && guard++ < 80) { var up = personById(h.parent); if (!up) break; h = headOf(up); delete state.collapsed[h.id]; }
    var rd = rootDepth(p); if (rd.root) state.troot = rd.root.id;
    state.tsel = p.id; state.tab = 'tree'; pendingCenter = p.id;
    render(); window.scrollTo(0, 0);
  }
  function searchPeople(q) {
    var f = fold(q.trim()); if (!f) return [];
    return state.tree.people.filter(function (p) { return fold(p.name).indexOf(f) >= 0; }).slice(0, 8);
  }
  function updateSearch(q) {
    var box = $('#sres'); if (!box) return;
    if (!q.trim()) { box.hidden = true; box.innerHTML = ''; return; }
    var res = searchPeople(q);
    box.hidden = false;
    box.innerHTML = res.length ? res.map(function (p) {
      var rd = rootDepth(p), g = rd.root ? descOf(rd.root, rd.root.gen + rd.depth) : '';
      return '<button type="button" data-act="reveal" data-id="' + esc(p.id) + '"><b>' + esc(p.name) + '</b><small>' + esc([g, p.note].filter(Boolean).join(' · ')) + '</small></button>';
    }).join('') : '<div class="none">Không thấy người nào có tên này.</div>';
  }

  /* ---------- Tab Giỗ ---------- */
  // Danh sách theo dõi: lưu trên máy này, theo từng nhánh (không đụng tới dữ liệu gia phả)
  var KEY_WATCH = 'gp_watch_v1';
  function watchOf(rid) { var m = LS.get(KEY_WATCH, {}); return m && Array.isArray(m[rid]) ? m[rid] : []; }
  function setWatch(rid, ids) { var m = LS.get(KEY_WATCH, {}); if (!m || typeof m !== 'object') m = {}; m[rid] = ids; LS.set(KEY_WATCH, m); }
  function branchDead(cur) {
    var seen = {}, out = [];
    collect(cur.personId, []).forEach(function (id) { if (seen[id]) return; seen[id] = 1; var p = personById(id); if (p && p.dead) out.push(p); });
    return out;
  }
  function gioRow(o) {
    var gl = lunarOf(o.g.date), dw = DOW[L.dow(o.g.date.d, o.g.date.m, o.g.date.y)];
    var r = o.root.root, gen = r ? r.gen + o.root.depth : null;
    var left = o.g.dd === 0 ? 'Hôm nay' : o.g.dd === 1 ? 'Ngày mai' : 'còn ' + o.g.dd + ' ngày';
    return '<li><button class="row' + (o.g.dd === 0 ? ' today' : '') + '" data-act="reveal" data-id="' + esc(o.p.id) + '"><span class="ico">' + LOTUS + '</span><span class="row-body">' +
      '<span class="row-name">' + esc(o.p.name) + (o.g.n && o.g.n >= 1 ? '<span class="badge">Giỗ lần thứ ' + o.g.n + '</span>' : '') + '</span>' +
      (o.dl.d ? '<span class="row-sub" style="display:block">Mất ' + esc(lunTxt(o.dl)) + (o.dl.y ? ' năm ' + o.dl.y : '') + '</span>' : '') +
      (ageTxt(o.dl) ? '<span class="row-sub" style="display:block">' + esc(ageTxt(o.dl).charAt(0).toUpperCase() + ageTxt(o.dl).slice(1)) + '</span>' : '') +
      '<span class="row-sub" style="display:block">Giỗ ' + esc(lunTxt(gl)) + ' · ' + esc(dw) + ' ' + pad(o.g.date.d) + '/' + pad(o.g.date.m) + '/' + o.g.date.y + '</span>' +
      (gen ? '<span class="row-sub" style="display:block">' + esc(descOf(r, gen)) + '</span>' : '') +
      '</span><span class="row-right"><b>' + left + '</b></span></button></li>';
  }
  function gioItems(cur) {
    var out = [];
    branchDead(cur).forEach(function (p) {
      var dl = deathLunar(p); if (!dl || !(dl.d || (dl.gd && dl.gm))) return;
      var g = gioNext(dl, state.today); if (!g) return;
      out.push({ p: p, dl: dl, g: g, root: rootDepth(p) });
    });
    out.sort(function (a, b) { return a.g.dd - b.g.dd || a.p.name.localeCompare(b.p.name, 'vi'); });
    return out;
  }
  function renderGio() {
    var T = state.tree, cur = rootById(state.troot) || T.roots[0] || null, html = '';
    if (!state.loaded) { $('#view').innerHTML = '<section class="card"><p class="note" style="margin:0">Đang tải gia phả…</p></section>'; return; }
    if (!cur) { $('#view').innerHTML = '<section class="card"><p class="note" style="margin:0">Chưa có nhánh nào. Thêm gốc ở tab Dòng họ trước.</p></section>'; return; }
    var rp = personById(cur.personId);
    html += '<section class="card gio-head"><div class="gh-t">Nhánh: <b>' + esc(cur.name) + '</b></div>' +
      '<div class="gh-s">Cây gia phả: ' + esc(rp ? rp.name : '') + ' (đời ' + cur.gen + ')' + (cur.clan || cur.branch ? ' · ' + esc([cur.clan, cur.branch].filter(Boolean).join(' ')) : '') + '</div>' +
      (T.roots.length > 1 ? '<div class="gh-c">' + T.roots.map(function (r) { return '<button class="fchip" data-act="gBranch" data-id="' + esc(r.id) + '" aria-pressed="' + (r.id === cur.id) + '">' + esc(r.name) + '</button>'; }).join('') + '</div>' : '') +
      '</section>';
    var items = gioItems(cur), w = watchOf(cur.id), mine = items.filter(function (o) { return w.indexOf(o.p.id) >= 0; });
    html += '<div class="gio-sec"><h2>Ngày giỗ của những người bạn quan tâm</h2><button class="btn gio-pick" data-act="gWatch">Chọn người theo dõi</button></div>';
    if (mine.length) html += '<ul class="rows cards gio-mine">' + mine.map(gioRow).join('') + '</ul>';
    else html += '<section class="card"><p class="note" style="margin:0">' + (w.length ? 'Những người bạn chọn chưa có ngày giỗ.' : 'Bạn chưa chọn ai. Bấm “Chọn người theo dõi” để ưu tiên hiển thị ngày giỗ của những người bạn quan tâm.') + '</p></section>';
    html += '<button class="gio-all" data-act="gAll" aria-expanded="' + !!state.gioAll + '"><span>Xem tất cả ngày giỗ (' + items.length + ')</span><span class="chev">' + (state.gioAll ? '▲' : '▼') + '</span></button>';
    if (state.gioAll) html += items.length ? '<ul class="rows cards">' + items.map(gioRow).join('') + '</ul>' : '<section class="card"><p class="note" style="margin:0">Chưa có ai trong nhánh này có ngày giỗ. Chọn một người trên cây, bấm “Ngày mất” (ở chế độ sửa).</p></section>';
    $('#view').innerHTML = html;
  }
  function watchRows(cur, q) {
    var w = watchOf(cur.id), f = fold(q || '');
    return branchDead(cur).filter(function (p) { return !f || fold(p.name).indexOf(f) >= 0; })
      .sort(function (a, b) { return a.name.localeCompare(b.name, 'vi'); })
      .map(function (p) {
        var gen = genOf(p);
        return '<label class="wrow"><input type="checkbox" name="w" value="' + esc(p.id) + '"' + (w.indexOf(p.id) >= 0 ? ' checked' : '') + '><span><b>' + esc(p.name) + '</b>' + (gen ? '<small> · đời ' + gen + '</small>' : '') + '</span></label>';
      }).join('') || '<p class="note" style="margin:8px 0">Không có người đã mất nào' + (q ? ' khớp tìm kiếm.' : ' trong nhánh này.') + '</p>';
  }
  var wctx = null;
  function openWatch() {
    var cur = rootById(state.troot) || state.tree.roots[0]; if (!cur) return;
    wctx = cur.id;
    dlg.innerHTML = '<form class="form" id="wForm" novalidate autocomplete="off"><h2>Chọn người theo dõi</h2>' +
      '<p class="note" style="margin:0">Nhánh: ' + esc(cur.name) + '. Danh sách này chỉ lưu trên máy này, không làm đổi gia phả.</p>' +
      '<input type="search" id="wq" placeholder="Tìm theo họ tên…"><div class="wlist" id="wl">' + watchRows(cur, '') + '</div>' +
      '<div class="actions"><button type="button" class="btn" id="wClear">Bỏ chọn tất cả</button><span class="grow"></span><button type="button" class="btn primary" id="wDone">Xong</button></div></form>';
    if (!dlg.open) dlg.showModal();
  }
  function wToggle(id, on) {
    var w = watchOf(wctx).filter(function (x) { return x !== id; }); if (on) w.push(id); setWatch(wctx, w);
  }

  /* ---------- Form: nhánh / gốc ---------- */
  function sexSeg(v) {
    return '<div class="seg" role="group" aria-label="Giới tính"><label><input type="radio" name="sex" value="m"' + (v !== 'f' ? ' checked' : '') + '><span>Nam</span></label>' +
      '<label><input type="radio" name="sex" value="f"' + (v === 'f' ? ' checked' : '') + '><span>Nữ</span></label></div>';
  }
  function needEdit() { if (state.edit) return false; toast('Đang ở chế độ xem. Bật chế độ sửa trong Cài đặt.'); return true; }
  function openRootForm(id) {
    if (needEdit()) return;
    var r = id ? rootById(id) : null; if (id && !r) return;
    rctx = r ? r.id : null;
    var v = r || { name: state.tree.roots.length ? 'Nhánh ' + (state.tree.roots.length + 1) : 'Nhánh nội', clan: '', branch: '', gen: 1, desc: '' };
    dlg.innerHTML = '<form class="form" id="rForm" novalidate autocomplete="off"><h2>' + (r ? 'Sửa nhánh' : 'Thêm gốc') + '</h2>' +
      '<label>Tên nhánh<input type="text" name="rname" maxlength="30" placeholder="VD: Nhánh nội" value="' + esc(v.name) + '"></label>' +
      '<div class="row2"><label>Họ / tộc<input type="text" name="clan" maxlength="30" placeholder="VD: Nguyễn" value="' + esc(v.clan) + '"></label>' +
      '<label>Chi / phái<input type="text" name="branch" maxlength="30" placeholder="VD: đệ ngũ" value="' + esc(v.branch) + '"></label></div>' +
      '<label>Câu miêu tả (không bắt buộc)<input type="text" name="desc" maxlength="200" placeholder="VD: Dòng họ Nguyễn ở làng …" value="' + esc(v.desc || '') + '"></label>' +
      '<label>Người gốc ở đời thứ<input type="number" name="gen" inputmode="numeric" min="1" max="99" value="' + esc(v.gen) + '"></label>' +
      '<p class="note" style="margin:0">Họ, chi và đời dùng để hiện “Nguyễn đệ ngũ · đời thứ 10” khi chọn một người. Đời của con cháu tự tính theo người gốc. Câu miêu tả hiện ngay dưới tên nhánh.</p>' +
      (r ? '' : '<div class="lbl">Người gốc</div><label>Họ tên<input type="text" name="pname" maxlength="60" placeholder="VD: Nguyễn Văn An"></label>' + sexSeg('m')) +
      '<p class="err" id="formErr"></p><div class="actions">' + (r ? '<button type="button" class="btn danger" id="rDel">Xoá nhánh</button><span class="grow"></span>' : '') +
      '<button type="button" class="btn" id="cancelBtn">Huỷ</button><button type="submit" class="btn primary">Lưu</button></div></form>';
    if (!dlg.open) dlg.showModal();
  }
  function saveRoot() {
    var f = $('#rForm').elements, err = $('#formErr');
    var name = f.rname.value.trim(), gen = parseInt(f.gen.value, 10);
    if (!name) { err.textContent = 'Hãy nhập tên nhánh.'; return; }
    if (!(gen >= 1 && gen <= 99)) { err.textContent = 'Đời phải từ 1 đến 99.'; return; }
    var vals = { name: name, clan: f.clan.value.trim(), branch: f.branch.value.trim(), desc: f.desc.value.trim(), gen: gen };
    if (rctx) Object.assign(rootById(rctx), vals);
    else {
      var pn = f.pname.value.trim();
      if (!pn) { err.textContent = 'Hãy nhập họ tên người gốc.'; return; }
      var p = { id: uid(), name: pn, sex: f.sex.value === 'f' ? 'f' : 'm', note: '', bd: null, bm: null, by: null, dead: false, death: null, spouse: null, isSpouse: false, parent: null };
      var r = Object.assign({ id: uid(), personId: p.id }, vals);
      state.tree.people.push(p); state.tree.roots.push(r);
      state.troot = r.id; state.tsel = null; tvFit = true;
    }
    persistTree(); dlg.close(); toast('Đã lưu'); render();
  }
  function removePeople(idSet) {
    state.tree.people = state.tree.people.filter(function (p) { return !idSet[p.id]; });
    if (idSet[state.tsel]) state.tsel = null;
  }
  function deleteRoot() {
    var r = rootById(rctx); if (!r) return;
    var ids = collect(r.personId, []);
    if (!confirm('Xoá nhánh “' + r.name + '” và ' + ids.length + ' người trong nhánh này?')) return;
    var set = {}; ids.forEach(function (i) { set[i] = 1; });
    removePeople(set);
    state.tree.roots = state.tree.roots.filter(function (x) { return x.id !== r.id; });
    state.troot = state.tree.roots.length ? state.tree.roots[0].id : null; tvFit = true;
    persistTree(); dlg.close(); toast('Đã xoá nhánh'); render();
  }

  /* ---------- Form: người ---------- */
  function openPersonForm(id, ctx) {
    if (needEdit()) return;
    var p = id ? personById(id) : null; if (id && !p) return;
    pctx = { id: id || null, kind: ctx && ctx.kind, of: ctx && ctx.of };
    var base = p || { name: '', sex: 'm', note: '', bd: '', bm: '', by: '' };
    if (!p && ctx && ctx.kind === 'spouse') { var o = personById(ctx.of); if (!o || o.spouse) return; base = Object.assign({}, base, { sex: o.sex === 'm' ? 'f' : 'm' }); }
    if (!p && ctx && ctx.kind === 'child' && !personById(ctx.of)) return;
    var title = p ? 'Sửa thông tin' : (ctx && ctx.kind === 'spouse' ? 'Thêm vợ/chồng' : 'Thêm con');
    dlg.innerHTML = '<form class="form" id="pForm" novalidate autocomplete="off"><h2>' + title + '</h2>' +
      '<label>Họ tên<input type="text" name="pname" maxlength="60" placeholder="VD: Nguyễn Văn Bình" value="' + esc(base.name) + '"></label>' + sexSeg(base.sex) +
      '<label>Quan hệ / ghi chú<input type="text" name="note" maxlength="60" placeholder="VD: Ông nội, con trưởng…" value="' + esc(base.note || '') + '"></label>' +
      '<div class="lbl">Ngày sinh (không bắt buộc)</div><div class="row3"><label>Ngày<input type="number" name="bd" inputmode="numeric" min="1" max="31" value="' + esc(base.bd || '') + '"></label>' +
      '<label>Tháng<input type="number" name="bm" inputmode="numeric" min="1" max="12" value="' + esc(base.bm || '') + '"></label>' +
      '<label>Năm<input type="number" name="by" inputmode="numeric" min="1000" max="2199" value="' + esc(base.by || '') + '"></label></div>' +
      '<p class="err" id="formErr"></p>' +
      '<button type="button" class="ghost" id="pDead">Người đã mất? Nhập ngày mất</button><div class="actions">' + (p ? '<button type="button" class="btn danger" id="pDel">Xoá</button><span class="grow"></span>' : '') +
      '<button type="button" class="btn" id="cancelBtn">Huỷ</button><button type="submit" class="btn primary">Lưu</button></div></form>';
    if (!dlg.open) dlg.showModal();
  }
  function savePerson() {
    var goDeath = pDeadFlag; pDeadFlag = false;
    var f = $('#pForm').elements, err = $('#formErr');
    var num = function (n) { var x = parseInt(f[n].value, 10); return isNaN(x) ? null : x; };
    var name = f.pname.value.trim(), bd = num('bd'), bm = num('bm'), by = num('by');
    if (!name) { err.textContent = 'Hãy nhập họ tên.'; return; }
    if ((bd && (bd < 1 || bd > 31)) || (bm && (bm < 1 || bm > 12))) { err.textContent = 'Ngày hoặc tháng sinh không hợp lệ.'; return; }
    if (by != null && (by < 1000 || by > 2199)) { err.textContent = 'Năm sinh không hợp lệ.'; return; }
    var vals = { name: name, sex: f.sex.value === 'f' ? 'f' : 'm', note: f.note.value.trim(), bd: bd, bm: bm, by: by };
    var p;
    if (pctx.id) { p = personById(pctx.id); Object.assign(p, vals); }
    else {
      var of = personById(pctx.of);
      p = Object.assign({ id: uid(), dead: false, death: null, spouse: null, isSpouse: false, parent: null }, vals);
      if (pctx.kind === 'spouse') { if (!of || of.spouse) return; p.isSpouse = true; p.spouse = of.id; of.spouse = p.id; }
      else { if (!of) return; p.parent = headOf(of).id; delete state.collapsed[headOf(of).id]; }
      state.tree.people.push(p); tvFit = true;
    }
    state.tsel = p.id;
    persistTree(); dlg.close(); toast('Đã lưu'); render();
    if (goDeath) openDeathForm(p.id);
  }
  function deletePerson() {
    var p = personById(pctx.id); if (!p) return;
    var ids, set = {};
    if (p.isSpouse) ids = [p.id]; else ids = collect(p.id, []);
    if (!confirm(ids.length > 1 ? 'Xoá “' + p.name + '” và ' + (ids.length - 1) + ' người liên quan (vợ/chồng, con cháu)?' : 'Xoá “' + p.name + '”?')) return;
    ids.forEach(function (i) { set[i] = 1; });
    if (p.isSpouse) { var h = personById(p.spouse); if (h) h.spouse = null; }
    removePeople(set);
    var r = state.tree.roots.filter(function (x) { return set[x.personId]; })[0];
    if (r) { state.tree.roots = state.tree.roots.filter(function (x) { return x.id !== r.id; }); state.troot = state.tree.roots.length ? state.tree.roots[0].id : null; tvFit = true; }
    persistTree(); dlg.close(); toast('Đã xoá'); render();
  }

  /* ---------- Form: ngày mất (chỉ âm lịch) ---------- */
  function openDeathForm(id) {
    if (needEdit()) return;
    var p = personById(id); if (!p) return;
    dctx = p.id;
    var dd = deathLunar(p) || { d: '', m: '', y: '', leap: false };
    dlg.innerHTML = '<form class="form" id="dForm" novalidate autocomplete="off"><h2>Ngày mất · ' + esc(p.name) + '</h2>' +
      '<p class="note" style="margin:0">Nhập ngày mất theo <b>âm lịch</b>. Ngày giỗ tự tính: luôn là ngày liền trước ngày mất. Chưa biết ngày mất thì để trống ngày và tháng.</p>' +
      '<div class="row3"><label>Ngày mất (âm)<input type="number" name="d" inputmode="numeric" min="1" max="30" value="' + esc(dd.d || '') + '"></label>' +
      '<label>Tháng<input type="number" name="m" inputmode="numeric" min="1" max="12" value="' + esc(dd.m || '') + '"></label>' +
      '<label>Năm mất (âm)<input type="number" name="y" inputmode="numeric" min="1000" max="2199" placeholder="VD: 2022" value="' + esc(dd.y || '') + '"></label></div>' +
      '<label class="chk"><input type="checkbox" name="leap"' + (dd.leap ? ' checked' : '') + '> Tháng nhuận</label>' +
      '<div class="row2"><label>Thọ (tuổi)<input type="number" name="tho" inputmode="numeric" min="1" max="130" value="' + esc(dd.tho || '') + '"></label>' +
      '<label>Hưởng dương (tuổi)<input type="number" name="duong" inputmode="numeric" min="1" max="130" value="' + esc(dd.duong || '') + '"></label></div>' +
      '<p class="note" style="margin:6px 0 0">Ngày giỗ riêng: chỉ nhập nếu gia đình giỗ vào ngày khác. Để trống thì giỗ vào ngày liền trước ngày mất.</p>' +
      '<div class="row3"><label>Ngày giỗ (âm)<input type="number" name="gd" inputmode="numeric" min="1" max="30" value="' + esc(dd.gd || '') + '"></label>' +
      '<label>Tháng<input type="number" name="gm" inputmode="numeric" min="1" max="12" value="' + esc(dd.gm || '') + '"></label>' +
      '<label class="chk" style="align-self:end"><input type="checkbox" name="gleap"' + (dd.gleap ? ' checked' : '') + '> Nhuận</label></div>' +
      '<p class="preview" id="dprev"></p>' +
      '<p class="err" id="formErr"></p><div class="actions">' + (p.dead ? '<button type="button" class="btn danger" id="dClear">Bỏ đánh dấu đã mất</button><span class="grow"></span>' : '') +
      '<button type="button" class="btn" id="cancelBtn">Huỷ</button><button type="submit" class="btn primary">Lưu</button></div></form>';
    syncDeath();
    if (!dlg.open) dlg.showModal();
  }
  function readDeath() {
    var f = $('#dForm').elements, num = function (n) { var x = parseInt(f[n].value, 10); return isNaN(x) ? null : x; };
    return { d: num('d'), m: num('m'), y: num('y'), leap: f.leap.checked, tho: num('tho'), duong: num('duong'), gd: num('gd'), gm: num('gm'), gleap: f.gleap.checked };
  }
  function validOwn(v) {
    if (!v.gd && !v.gm) return '';
    if (!v.gd || !v.gm) return 'Ngày giỗ riêng: hãy nhập cả ngày và tháng, hoặc để trống cả hai.';
    if (v.gm < 1 || v.gm > 12 || v.gd < 1 || v.gd > 30) return 'Ngày giỗ riêng không hợp lệ.';
    return '';
  }
  function validDeath(v) {
    var oe = validOwn(v); if (oe) return oe;
    if (!v.d && !v.m) { if (v.y != null && (v.y < 1000 || v.y > 2199)) return 'Năm mất không hợp lệ.'; return (v.tho != null && (v.tho < 1 || v.tho > 130)) || (v.duong != null && (v.duong < 1 || v.duong > 130)) ? 'Tuổi phải từ 1 đến 130.' : ''; }
    if (!v.d || !v.m) return 'Hãy nhập cả ngày và tháng, hoặc để trống cả hai nếu chưa biết ngày mất.';
    if (v.m < 1 || v.m > 12 || v.d < 1) return 'Ngày hoặc tháng không hợp lệ.';
    if (v.d > 30) return 'Ngày âm lịch tối đa là 30.';
    if (v.y != null && (v.y < 1000 || v.y > 2199)) return 'Năm mất không hợp lệ.';
    if ((v.tho != null && (v.tho < 1 || v.tho > 130)) || (v.duong != null && (v.duong < 1 || v.duong > 130))) return 'Tuổi phải từ 1 đến 130.';
    if (v.y != null && v.y >= 1900 && !resolveLunar(v.d, v.m, v.y, v.leap)) return 'Ngày âm lịch này không tồn tại ở năm ' + v.y + '.';
    return '';
  }
  function syncDeath() {
    if (!$('#dForm')) return;
    var v = readDeath(), pv = $('#dprev');
    if (!validOwn(v) && v.gd && v.gm && (!v.d || !v.m)) { pv.textContent = 'Ngày giỗ: ' + v.gd + '/' + v.gm + (v.gleap ? ' nhuận' : '') + ' âm (ngày bạn nhập).'; return; }
    if (!v.d && !v.m && !validDeath(v)) { pv.textContent = 'Chưa rõ ngày mất: vẫn được ghi là đã mất, nhưng chưa có ngày giỗ.'; return; }
    if (!v.d || !v.m || validDeath(v)) { pv.textContent = 'Nhập ngày và tháng để xem ngày giỗ.'; return; }
    var Y = v.y || state.today.y, r = resolveLunar(v.d, v.m, Y, v.leap);
    if (!r) { pv.textContent = 'Không tìm được ngày tương ứng.'; return; }
    var gr = L.addDays(r, -1), gl = lunarOf(gr);
    if (v.gd && v.gm) { pv.textContent = 'Ngày giỗ: ' + v.gd + '/' + v.gm + (v.gleap ? ' nhuận' : '') + ' âm (ngày bạn nhập, không tính từ ngày mất).'; return; }
    pv.textContent = 'Ngày mất tương đương ' + pad(r.d) + '/' + pad(r.m) + '/' + r.y + ' dương. Ngày giỗ: ' + lunTxt(gl) + ' (' + pad(gr.d) + '/' + pad(gr.m) + '/' + gr.y + ' dương)' + (v.y ? '' : ' · tính theo năm ' + Y);
  }
  function saveDeath() {
    var v = readDeath(), msg = validDeath(v), p = personById(dctx);
    if (msg) { $('#formErr').textContent = msg; return; }
    if (!p) return;
    p.dead = true; p.death = { d: v.d, m: v.m, y: v.y, leap: v.leap, tho: v.tho, duong: v.duong };
    if (v.gd && v.gm) { p.death.gd = v.gd; p.death.gm = v.gm; p.death.gleap = v.gleap; }
    persistTree(); dlg.close(); toast('Đã lưu'); render();
  }
  function clearDeath() {
    var p = personById(dctx); if (!p) return;
    if (!confirm('Bỏ đánh dấu đã mất của “' + p.name + '”?')) return;
    p.dead = false; p.death = null;
    persistTree(); dlg.close(); toast('Đã bỏ đánh dấu đã mất'); render();
  }

  /* ---------- Hộp nhập mật khẩu ---------- */
  function askPw(title, note, cb) {
    pwCb = cb;
    dlg.innerHTML = '<form class="form" id="pwForm" novalidate autocomplete="off"><h2>' + esc(title) + '</h2>' + (note ? '<p class="note" style="margin:0">' + esc(note) + '</p>' : '') +
      '<label>Mật khẩu<input type="password" name="pw" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"></label>' +
      '<p class="err" id="formErr"></p><div class="actions"><button type="button" class="btn" id="cancelBtn">Huỷ</button><button type="submit" class="btn primary" id="pwOk">Xác nhận</button></div></form>';
    if (!dlg.open) dlg.showModal();
  }
  function submitPw() {
    var pw = $('#pwForm').elements.pw.value, err = $('#formErr'), ok = $('#pwOk');
    if (!pw) { err.textContent = 'Hãy nhập mật khẩu.'; return; }
    ok.disabled = true; err.textContent = '';
    pwCb(pw).then(function (msg) {
      if (msg) { err.textContent = msg; ok.disabled = false; } else dlg.close();
    });
  }

  /* ---------- Chế độ sửa ---------- */
  function enableEdit(pw) {
    return api('POST', '/api/auth', pw).then(function (r) {
      if (r.status !== 200) return errText(r);
      if (r.data.role !== 'edit') return 'Đây là mật khẩu xem. Cần nhập mật khẩu sửa.';
      // Đồng bộ bản mới nhất trước khi bật quyền sửa để không ghi đè cache cũ.
      return fetchTree(pw, false).then(function (msg) {
        if (msg) return msg;
        state.edit = true; state.editPw = pw;
        toast('Đã bật chế độ sửa');
        render();
        return null;
      });
    }).catch(function () { return 'Không kết nối được máy chủ.'; });
  }
  function disableEdit() {
    if (state.dirty && !confirm('Còn thay đổi chưa lưu lên máy chủ. Vẫn tắt chế độ sửa?')) { render(); return; }
    state.edit = false; state.editPw = null; state.dirty = false;
    toast('Đã tắt chế độ sửa'); refresh(false); render();
  }

  /* ---------- Cài đặt ---------- */
  function renderSettings() {
    var n = state.tree.people.length, e = state.edit;
    var stat = !state.loaded ? 'Chưa tải' : state.offline ? 'Bản đã lưu trên máy (không có mạng)' : state.dirty ? 'Có thay đổi chưa lưu' : 'Đã đồng bộ';
    var html = '<section class="card"><h2>Dữ liệu</h2>' +
      '<div class="set-line"><span>Số người</span><span>' + n + '</span></div>' +
      '<div class="set-line"><span>Phiên bản dữ liệu</span><span>' + state.version + '</span></div>' +
      '<div class="set-line"><span>Trạng thái</span><span>' + esc(stat) + '</span></div>' +
      '<div class="btns"><button class="btn" data-act="refresh">Cập nhật từ máy chủ</button>' + (e && state.dirty ? '<button class="btn primary" data-act="retry">Lưu lại</button>' : '') + '</div></section>';
    html += '<section class="card"><h2>Chỉnh sửa</h2>' +
      '<label class="set-line sw"><span>Chế độ sửa</span><input type="checkbox" data-set="edit"' + (e ? ' checked' : '') + '></label>' +
      '<p class="note">Cần mật khẩu sửa. Mọi thay đổi được lưu lên máy chủ ngay, người khác mở app sẽ thấy sau khi cập nhật.</p>' +
      (e ? '<div class="btns"><button class="btn danger" data-act="wipe">Xoá toàn bộ gia phả</button></div>' : '') + '</section>';
    html += '<section class="card"><h2>Sao lưu</h2><div class="btns"><button class="btn" data-act="export">Xuất file JSON</button>' + (e ? '<button class="btn" data-act="import">Nhập từ file</button><button class="btn" data-act="backupKv">Cập nhật bản sao lưu rollback</button>' : '') + '</div>' +
      '<p class="note">File xuất ra không được mã hoá. Hãy giữ riêng tư, đừng đưa lên GitHub hay nơi công khai. Nhập file được cả bản sao lưu từ Lịch Việt. Bản sao lưu rollback trên máy chủ chỉ dành cho người có quyền sửa; thao tác sẽ tạm khoá ghi trong thời gian chụp snapshot.</p></section>';
    html += '<section class="card"><h2>Thiết bị này</h2><div class="btns"><button class="btn danger" data-act="forget">Khoá và xoá dữ liệu trên máy này</button></div>' +
      '<p class="note">Xoá bản lưu và mật khẩu đã nhớ trên máy này. Lần sau phải nhập lại mật khẩu. Dữ liệu trên máy chủ không bị ảnh hưởng.</p></section>';
    html += '<section class="card"><h2>Ứng dụng</h2><div class="set-line"><span>Phiên bản</span><span>' + esc(APP_VERSION) + '</span></div>' +
      '<div class="btns"><button class="btn" data-act="checkApp">Kiểm tra bản mới</button>' + (state.installEvt ? '<button class="btn primary" data-act="install">Cài lên màn hình chính</button>' : '') + '</div></section>';
    $('#view').innerHTML = html;
  }
  function backupKvSnapshot() {
    if (needEdit()) return;
    if (state.dirty || state.saving) { toast('Hãy lưu hết thay đổi trước khi tạo snapshot.'); return; }
    if (!confirm('Tạo snapshot rollback mới nhất trên máy chủ? Trong vài giây, các thiết bị sẽ tạm thời không thể lưu thay đổi.')) return;
    api('POST', '/api/admin/backup-to-kv', state.editPw).then(function (r) {
      if (r.status === 200 && r.data.ok) {
        toast('Đã cập nhật snapshot rollback — phiên bản ' + r.data.version);
      } else if (r.status === 409 || r.status === 423) {
        toast('Đang có thao tác sao lưu khác. Hãy thử lại sau.');
      } else {
        toast('Không tạo được snapshot. Hãy thử lại khi mạng ổn định.');
      }
    }).catch(function () { toast('Không kết nối được máy chủ để tạo snapshot.'); });
  }

  function exportData() {
    var obj = { app: 'giapha', exportedAt: new Date().toISOString(), tree: state.tree };
    var blob = new Blob([JSON.stringify(obj, null, 1)], { type: 'application/json' });
    var t = state.today, a = document.createElement('a');
    a.href = URL.createObjectURL(blob); a.download = 'giapha-' + t.y + '-' + pad(t.m) + '-' + pad(t.d) + '.json';
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(function () { URL.revokeObjectURL(a.href); }, 4000);
    toast('Đã xuất file');
  }
  function importData(file) {
    if (needEdit()) return;
    var rd = new FileReader();
    rd.onload = function () {
      var obj; try { obj = JSON.parse(rd.result); } catch (e) { toast('File không đọc được'); return; }
      var t = sanitizeTree(obj && obj.tree ? obj.tree : obj);
      if (!t || !t.people.length || !t.roots.length) { toast('File không có gia phả hợp lệ'); return; }
      if (!confirm('Thay toàn bộ gia phả hiện tại bằng file này (' + t.people.length + ' người)?')) return;
      state.tree = t; state.troot = t.roots[0].id; state.tsel = null; tvFit = true; state.seeded = false; seedCollapse();
      persistTree(); toast('Đã nhập ' + t.people.length + ' người'); render();
    };
    rd.onerror = function () { toast('File không đọc được'); };
    rd.readAsText(file);
  }
  function wipeTree() {
    if (needEdit()) return;
    if (!confirm('Xoá toàn bộ gia phả (' + state.tree.people.length + ' người) khỏi máy chủ?\nNên xuất file sao lưu trước. Không hoàn tác được.')) return;
    state.tree = emptyTree(); state.troot = null; state.tsel = null; state.collapsed = {}; tvFit = true;
    persistTree(); toast('Đã xoá gia phả'); render();
  }
  function forgetDevice() {
    if (!confirm('Khoá app và xoá dữ liệu gia phả đã lưu trên máy này?')) return;
    cacheWriteSeq++; // ngăn tác vụ mã hoá đang chờ ghi cache trở lại sau khi xoá
    [KEY_CACHE, LEGACY_CACHE, 'gp_ok_v1', 'gp_pw_v1', KEY_COL].forEach(LS.del);
    state.tree = emptyTree(); state.version = 0; state.loaded = false; state.viewPw = null; state.edit = false; state.editPw = null;
    state.dirty = false; state.collapsed = {}; state.seeded = false; state.tsel = null; state.troot = null; state.locked = true; state.tab = 'tree';
    render();
  }

  /* ---------- Màn hình khoá ---------- */
  function renderLock() {
    $('#view').innerHTML = '<div class="lock"><form class="lock-card" id="lockForm" novalidate autocomplete="off"><div class="seal"><span>Họ</span></div><h1>Thế phả lưu truyền hậu thế</h1><small class="sub">Cội nguồn dòng họ</small><p>Nhập mật khẩu để xem</p>' +
      '<input type="password" name="pw" id="lpw" aria-label="Mật khẩu" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false">' +
      '<p class="note">Nếu không có mạng, mật khẩu này cũng dùng để mở bản sao lưu đã mã hoá trên thiết bị.</p>' +
      '<p class="err" id="lerr" role="alert"></p><button class="btn" type="submit" id="lbtn">Mở</button></form></div>';
    var i = $('#lpw'); if (i) i.focus();
  }
  function doLogin() {
    var pw = $('#lpw').value, err = $('#lerr'), btn = $('#lbtn');
    if (!pw) { err.textContent = 'Hãy nhập mật khẩu.'; return; }
    btn.disabled = true; err.textContent = 'Đang kiểm tra…';
    state.loaded = false;
    api('GET', '/api/tree', pw).then(function (r) {
      if (r.status !== 200) { err.textContent = errText(r); btn.disabled = false; return; }
      state.viewPw = pw; state.locked = false; state.tab = 'tree';
      applyServer(r.data); tvFit = true; render();
    }).catch(function () {
      loadCache(pw).then(function (cached) {
        if (!cached) {
          err.textContent = 'Không có mạng hoặc mật khẩu không mở được bản lưu trên thiết bị.';
          btn.disabled = false; return;
        }
        state.viewPw = pw; state.locked = false; state.tab = 'tree';
        applyServer({ version: cached.version, tree: cached.tree });
        state.offline = true; updateStatus(); tvFit = true; render();
      });
    });
  }

  /* ---------- Điều khiển chung ---------- */
  var toastTimer;
  function toast(msg) {
    var t = $('#toast'); t.textContent = msg; t.classList.add('show');
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { t.classList.remove('show'); }, 3200);
  }
  function render() {
    document.body.classList.toggle('locked', state.locked);
    if (state.locked) { updateStatus(); renderLock(); return; }
    document.body.classList.toggle('on-tree', state.tab === 'tree');
    $('#title').textContent = { tree: 'Thế phả lưu truyền hậu thế', gio: 'Ngày giỗ', settings: 'Cài đặt' }[state.tab];
    document.querySelectorAll('#tabs button').forEach(function (b) { b.setAttribute('aria-current', b.dataset.tab === state.tab ? 'page' : 'false'); });
    updateStatus();
    ({ tree: renderTree, gio: renderGio, settings: renderSettings })[state.tab]();
  }
  function goTab(tab) { state.tab = tab; render(); window.scrollTo(0, 0); }

  $('#tabs').addEventListener('click', function (e) {
    var b = e.target.closest('button[data-tab]'); if (b) goTab(b.dataset.tab);
  });
  // Làm mới: đưa trang về 100%, cây về như lúc mở (3 đời, zoom mặc định), rồi tải dữ liệu mới nhất
  function resetAll() {
    var m = document.querySelector('meta[name=viewport]');
    if (m) {
      var orig = m.getAttribute('content');
      m.setAttribute('content', 'width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover');
      setTimeout(function () { m.setAttribute('content', orig); }, 300);
    }
    state.seeded = false; if (state.loaded) seedCollapse();
    state.tsel = null; tvFit = true; state.tab = 'tree';
    window.scrollTo(0, 0);
    if (state.locked) { render(); return; }
    render();
    if (state.dirty) { toast('Đã đưa về như lúc mở. Còn thay đổi chưa lưu nên chưa tải lại dữ liệu.'); return; }
    refresh(true);
  }
  $('#bReset').addEventListener('click', resetAll);
  $('#bstat').addEventListener('click', function () { if (state.edit && state.dirty) push(); else if (state.offline) refresh(true); });

  var main = $('#view');
  main.addEventListener('click', function (e) {
    var el = e.target.closest('[data-act]');
    if (!el) { var sb = $('#sres'); if (sb && !e.target.closest('.sbox')) sb.hidden = true; return; }
    switch (el.dataset.act) {
      case 'tBranch': state.troot = el.dataset.id; state.tsel = null; tvFit = true; renderTree(); break;
      case 'tAddRoot': openRootForm(null); break;
      case 'tEditRoot': openRootForm(state.troot); break;
      case 'tZoomIn': zoomBy(1.25); break;
      case 'tZoomOut': zoomBy(0.8); break;
      case 'tFit': fitAuto(); break;
      case 'tEdit': openPersonForm(state.tsel); break;
      case 'tDeath': openDeathForm(state.tsel); break;
      case 'tSpouse': openPersonForm(null, { kind: 'spouse', of: state.tsel }); break;
      case 'tChild': openPersonForm(null, { kind: 'child', of: state.tsel }); break;
      case 'reveal': reveal(el.dataset.id); break;
      case 'gBranch': state.troot = el.dataset.id; renderGio(); break;
      case 'gWatch': openWatch(); break;
      case 'gAll': state.gioAll = !state.gioAll; renderGio(); break;
      case 'refresh': refresh(true); break;
      case 'retry': push(); break;
      case 'export': exportData(); break;
      case 'backupKv': backupKvSnapshot(); break;
      case 'import': $('#importFile').click(); break;
      case 'wipe': wipeTree(); break;
      case 'forget': forgetDevice(); break;
      case 'checkApp': checkAppUpdate(true); break;
      case 'install': if (state.installEvt) { state.installEvt.prompt(); state.installEvt = null; } break;
    }
  });
  main.addEventListener('submit', function (e) { if (e.target.id === 'lockForm') { e.preventDefault(); doLogin(); } });
  main.addEventListener('input', function (e) { if (e.target.id === 'tq') updateSearch(e.target.value); });
  main.addEventListener('change', function (e) {
    if (e.target.id === 'lvl') { if (e.target.value) applyLevel(e.target.value); return; }
    if (e.target.dataset && e.target.dataset.set === 'edit') {
      if (e.target.checked) {
        e.target.checked = false;
        askPw('Bật chế độ sửa', 'Nhập mật khẩu sửa.', enableEdit);
      } else disableEdit();
    }
  });
  $('#importFile').addEventListener('change', function (e) {
    var f = e.target.files && e.target.files[0]; if (f) importData(f); e.target.value = '';
  });

  dlg.addEventListener('submit', function (e) {
    e.preventDefault();
    var id = e.target.id;
    if (id === 'rForm') saveRoot();
    else if (id === 'pForm') savePerson();
    else if (id === 'dForm') saveDeath();
    else if (id === 'pwForm') submitPw();
  });
  dlg.addEventListener('click', function (e) {
    var id = e.target.id;
    if (id === 'cancelBtn') dlg.close();
    else if (id === 'rDel') deleteRoot();
    else if (id === 'pDel') deletePerson();
    else if (id === 'dClear') clearDeath();
    else if (id === 'wDone') dlg.close();
    else if (id === 'wClear') { setWatch(wctx, []); dlg.querySelectorAll('input[name=w]').forEach(function (c) { c.checked = false; }); }
    else if (id === 'pDead') { pDeadFlag = true; savePerson(); }
  });
  dlg.addEventListener('input', function (e) {
    if (e.target.form && e.target.form.id === 'dForm') syncDeath();
    else if (e.target.id === 'wq') { var cur = rootById(wctx); if (cur) $('#wl').innerHTML = watchRows(cur, e.target.value); }
  });
  dlg.addEventListener('change', function (e) { if (e.target.name === 'w') wToggle(e.target.value, e.target.checked); });
  dlg.addEventListener('close', function () { if (dlg.open) return; /* đã mở form khác ngay sau khi đóng */ dlg.innerHTML = ''; pwCb = null; if (state.tab === 'settings' && !state.locked) renderSettings(); else if (state.tab === 'gio' && !state.locked) renderGio(); });

  document.addEventListener('keydown', function (e) {
    if (state.tab !== 'tree' || state.locked || dlg.open || e.ctrlKey || e.metaKey || e.altKey) return;
    var t = e.target && e.target.tagName; if (t === 'INPUT' || t === 'SELECT' || t === 'TEXTAREA') return;
    if (e.key === '+' || e.key === '=') { zoomBy(1.2); e.preventDefault(); }
    else if (e.key === '-' || e.key === '_') { zoomBy(1 / 1.2); e.preventDefault(); }
    else if (e.key === '0') { fitAuto(); e.preventDefault(); }
  });

  window.addEventListener('beforeinstallprompt', function (e) {
    e.preventDefault(); state.installEvt = e; if (state.tab === 'settings') render();
  });

  /* ---------- Qua nửa đêm & quay lại app ---------- */
  function rollover() {
    var n = vnToday();
    if (n.y === state.today.y && n.m === state.today.m && n.d === state.today.d) return;
    state.today = n;
    if (!dlg.open && !state.locked) render();
  }
  function scheduleMidnight() {
    var ms = 86400000 - ((Date.now() + 7 * 3600 * 1000) % 86400000) + 1000;
    setTimeout(function () { rollover(); scheduleMidnight(); }, ms);
  }
  document.addEventListener('visibilitychange', function () {
    if (document.hidden) return;
    rollover(); checkAppUpdate(false);
    if (!state.locked && !state.dirty && !state.saving && !dlg.open) refresh(false);
  });
  window.addEventListener('focus', rollover);

  /* ---------- Cập nhật phiên bản app (service worker) ---------- */
  var swReg = null, updating = false;
  function showUpdateBar(worker) {
    if ($('#updateBar')) return;
    var bar = document.createElement('div');
    bar.id = 'updateBar';
    bar.setAttribute('role', 'alert');
    bar.innerHTML = '<span>Có phiên bản mới của app</span><button class="btn primary" type="button">Cập nhật</button>';
    bar.querySelector('button').addEventListener('click', function () {
      updating = true;
      worker.postMessage({ type: 'SKIP_WAITING' });
    });
    document.body.appendChild(bar);
  }
  function watchWorker(reg) {
    var w = reg.installing;
    if (!w) return;
    w.addEventListener('statechange', function () {
      if (w.state === 'installed' && navigator.serviceWorker.controller) showUpdateBar(w);
    });
  }
  function checkAppUpdate(manual) {
    if (!swReg) { if (manual) toast('Chưa bật chế độ offline trên trình duyệt này'); return; }
    swReg.update().then(function () {
      if (!manual) return;
      return new Promise(function (resolve) {
        var t0 = Date.now();
        (function poll() {
          var el = Date.now() - t0;
          if ((el > 600 && !swReg.installing) || el > 8000) return resolve();
          setTimeout(poll, 200);
        })();
      }).then(function () {
        toast(swReg.waiting ? 'Có phiên bản mới, bấm Cập nhật' : 'Bạn đang dùng bản mới nhất');
      });
    }).catch(function () { if (manual) toast('Không kiểm tra được, hãy thử lại khi có mạng'); });
  }
  function initServiceWorker() {
    if (!('serviceWorker' in navigator)) return;
    navigator.serviceWorker.register('sw.js').then(function (reg) {
      swReg = reg;
      if (reg.waiting && navigator.serviceWorker.controller) showUpdateBar(reg.waiting);
      reg.addEventListener('updatefound', function () { watchWorker(reg); });
      setInterval(function () { checkAppUpdate(false); }, 2 * 3600 * 1000);
    }).catch(function () {});
    navigator.serviceWorker.addEventListener('controllerchange', function () {
      if (updating) location.reload();
    });
  }

  /* ---------- Khởi động ---------- */
  (function boot() {
    // Xoá cache và mật khẩu dạng rõ của các phiên bản cũ; từ bản này luôn khoá khi mở app.
    LS.del(LEGACY_CACHE); LS.del('gp_ok_v1'); LS.del('gp_pw_v1'); LS.del(KEY_COL);
    state.viewPw = null; state.locked = true;
    render();
  })();
  // font chữ có chân tải xong thì đo lại tên trên thẻ (để xuống dòng đúng)
  if (document.fonts && document.fonts.load) {
    Promise.all([document.fonts.load('700 12px "GP Serif"'), document.fonts.load('italic 12px "GP Serif"')]).then(function () {
      mctx = null; if (!state.locked && state.tab === 'tree' && !dlg.open) renderTree();
    }).catch(function () {});
  }
  scheduleMidnight();
  window.addEventListener('load', initServiceWorker);
})();
