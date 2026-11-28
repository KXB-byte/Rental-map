'use strict';

const APP_VERSION = '1.8.1';

/* ================= 工具 ================= */
const $ = s => document.querySelector(s);
const $$ = s => Array.from(document.querySelectorAll(s));

function esc(s) {
  return String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}
function fmtMin(m) {
  if (m == null) return '—';
  if (m < 60) return m + '分钟';
  const h = Math.floor(m / 60), r = m % 60;
  return r ? h + '小时' + r + '分' : h + '小时';
}
let toastTimer = null;
function toast(msg, ms) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), ms || 2400);
}
function blobToDataURL(blob) {
  return new Promise((res, rej) => {
    const r = new FileReader();
    r.onload = () => res(r.result);
    r.onerror = rej;
    r.readAsDataURL(blob);
  });
}

/* ================= 设置 ================= */
const SET_KEY = 'zf_settings_v1';
const DEFAULT_SETTINGS = {
  key: '', code: '',
  school: { address: '北京大学新奥工学大楼', lng: null, lat: null },
  company: { address: '京东科技大厦', lng: null, lat: null }
};
function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem(SET_KEY));
    if (s && s.school && s.company) return Object.assign({}, DEFAULT_SETTINGS, s);
  } catch (e) { /* 忽略损坏数据 */ }
  return JSON.parse(JSON.stringify(DEFAULT_SETTINGS));
}
function saveSettings() {
  localStorage.setItem(SET_KEY, JSON.stringify(settings));
}
let settings = loadSettings();

/* ================= IndexedDB ================= */
let db = null;
function openDB() {
  return new Promise((res, rej) => {
    const r = indexedDB.open('zufang-db', 1);
    r.onupgradeneeded = () => {
      const d = r.result;
      d.createObjectStore('listings', { keyPath: 'id' });
      const p = d.createObjectStore('photos', { keyPath: 'id' });
      p.createIndex('byListing', 'listingId');
    };
    r.onsuccess = () => res(r.result);
    r.onerror = () => rej(r.error);
  });
}
function idbReq(req) {
  return new Promise((res, rej) => { req.onsuccess = () => res(req.result); req.onerror = () => rej(req.error); });
}
function dbPut(store, val) {
  return idbReq(db.transaction(store, 'readwrite').objectStore(store).put(val));
}
function dbDel(store, key) {
  return idbReq(db.transaction(store, 'readwrite').objectStore(store).delete(key));
}
function dbAll(store) {
  return idbReq(db.transaction(store, 'readonly').objectStore(store).getAll());
}
function dbPhotosOf(listingId) {
  return idbReq(db.transaction('photos', 'readonly').objectStore('photos').index('byListing').getAll(listingId));
}
function dbClear() {
  return Promise.all([
    idbReq(db.transaction('listings', 'readwrite').objectStore('listings').clear()),
    idbReq(db.transaction('photos', 'readwrite').objectStore('photos').clear())
  ]);
}

/* ================= 全局状态 ================= */
let listings = [];
let map = null;
let amapLoaded = false;
let schoolMarker = null, companyMarker = null;
let listingMarkers = [];       // {marker, id}
let editingId = null;
let pendingFiles = { agent: [], field: [] };   // 待保存的新照片 File
let detailId = null;
// 对象 URL 按用途分桶管理，避免重渲染时误释放其他视图正在使用的图片
function makeTracker() {
  let urls = [];
  return {
    url(u) { urls.push(u); return u; },
    revoke() { urls.forEach(u => { try { URL.revokeObjectURL(u); } catch (e) {} }); urls = []; }
  };
}
const listTrack = makeTracker();
const detailTrack = makeTracker();
const formTrack = makeTracker();

/* ================= 高德加载 ================= */
function loadAmap() {
  return new Promise((resolve, reject) => {
    if (window.AMap) return resolve();
    if (!settings.key || !settings.code) return reject(new Error('no-key'));
    window._AMapSecurityConfig = { securityJsCode: settings.code };
    const s = document.createElement('script');
    s.src = 'https://webapi.amap.com/maps?v=2.0&key=' + encodeURIComponent(settings.key) +
      '&plugin=AMap.Geocoder,AMap.AutoComplete,AMap.PlaceSearch,AMap.Walking,AMap.Riding,AMap.Geolocation';
    s.onload = () => resolve();
    s.onerror = () => reject(new Error('load-fail'));
    document.head.appendChild(s);
  });
}

function geocodeAddress(addr) {
  return new Promise((res, rej) => {
    new AMap.Geocoder({ city: '北京', citylimit: true }).getLocation(addr, (st, rs) => {
      if (st === 'complete' && rs.geocodes && rs.geocodes.length) {
        const g = rs.geocodes[0];
        return res({ lng: g.location.lng, lat: g.location.lat, formatted: g.formattedAddress });
      }
      // 地理编码查不到时，用 POI 搜索兜底（楼栋、写字楼名更容易命中）
      new AMap.PlaceSearch({ city: '北京', citylimit: true }).search(addr, (st2, rs2) => {
        const pois = (st2 === 'complete' && rs2.poiList) ? rs2.poiList.pois : null;
        if (pois && pois.length && pois[0].location) {
          const p = pois[0];
          res({ lng: p.location.lng, lat: p.location.lat, formatted: p.name });
        } else {
          rej(new Error('geocode-fail'));
        }
      });
    });
  });
}

/* ---- 路线规划（每次新建实例，避免并发搜索互相覆盖） ---- */
function makePlanner(mode) {
  if (mode === 'ride') return new AMap.Riding();
  return new AMap.Walking();
}
let lastRouteError = ''; // 记录高德返回的失败原因，便于排查
const routeErrors = [];  // 本轮计算中出现的所有不同错误
function noteRouteError(msg) {
  lastRouteError = msg;
  if (routeErrors.indexOf(msg) < 0 && routeErrors.length < 4) routeErrors.push(msg);
}
function fmtRouteErr(mode, st, rs) {
  let detail = '';
  try {
    if (rs == null) detail = '';
    else if (typeof rs === 'string') detail = rs;
    else detail = rs.info || rs.message || rs.errmsg || JSON.stringify(rs);
  } catch (e) { detail = String(rs); }
  return MODE_LABEL[mode] + ' ' + st + (detail ? '（' + String(detail).slice(0, 100) + '）' : '');
}
function routeMinutesOnce(mode, from, to) {
  return new Promise(resolve => {
    let done = false;
    const finish = v => { if (!done) { done = true; resolve(v); } };
    setTimeout(() => finish({ min: null }), 15000); // 超时兜底
    try {
      const planner = makePlanner(mode);
      const cb = (st, rs) => {
        if (st !== 'complete' || !rs) {
          const info = rs && rs.info ? String(rs.info) : '';
          finish({ min: null, qps: info.indexOf('CUQPS') >= 0, err: fmtRouteErr(mode, st, rs) });
          return;
        }
        const r0 = rs.routes && rs.routes[0];
        const sec = r0 && r0.time;
        if (!sec) { finish({ min: null, err: MODE_LABEL[mode] + ' 无可用路线' }); return; }
        finish({
          min: Math.max(1, Math.round(sec / 60)),
          dist: r0.distance != null ? r0.distance : null
        });
      };
      planner.search([{ lnglat: [from.lng, from.lat] }, { lnglat: [to.lng, to.lat] }], cb);
    } catch (e) {
      finish({ min: null, err: MODE_LABEL[mode] + ' 异常：' + (e && e.message ? e.message : e) });
    }
  });
}
async function routeMinutes(mode, from, to) {
  // 遇到 QPS 限流时等待重试，最多 3 次
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await routeMinutesOnce(mode, from, to);
    if (r.min != null) return r;
    if (r.qps) { await new Promise(res => setTimeout(res, 2000)); continue; }
    if (r.err) noteRouteError(r.err);
    return { min: null, dist: null };
  }
  noteRouteError(MODE_LABEL[mode] + ' 持续限流，请稍后再试');
  return { min: null, dist: null };
}
const MODES = ['ride', 'ebike', 'walk'];
const MODE_LABEL = { ride: '🚴 自行车', ebike: '🛵 电动车', walk: '🚶 步行' };

const EBIKE_SPEED = 20; // 电动车均速 km/h：JS API 无电动车规划，用骑行真实路线距离推算
async function computeCommute(l) {
  const out = { school: {}, company: {} };
  routeErrors.length = 0;
  for (const tk of ['school', 'company']) {
    out[tk] = { ride: null, ebike: null, walk: null };
    const t = settings[tk];
    if (t.lng == null) continue;
    // 自行车（同时取路线距离，推算电动车时间）
    const ride = await routeMinutes('ride', l, t);
    out[tk].ride = ride.min;
    out[tk].ebike = ride.dist != null
      ? Math.max(1, Math.round(ride.dist / 1000 / EBIKE_SPEED * 60))
      : null;
    await new Promise(r => setTimeout(r, 800)); // 控制频率，避免触发高德 QPS 限流
    out[tk].walk = (await routeMinutes('walk', l, t)).min;
    await new Promise(r => setTimeout(r, 800));
  }
  return out;
}
// 通勤结果是否完全为空（用于判断需要重算 / 提示用户）
function commuteEmpty(c) {
  if (!c) return true;
  return ['school', 'company'].every(tk => MODES.every(m => !c[tk] || c[tk][m] == null));
}
// 通勤结果是否缺少当前交通方式的字段（旧数据迁移用，缺了会在启动时补算一次）
function commuteIncomplete(c) {
  if (!c) return true;
  return ['school', 'company'].some(tk => MODES.some(m => !c[tk] || !(m in c[tk])));
}

/* ================= 地图 ================= */
function initMap() {
  if (map) return;
  map = new AMap.Map('map', { zoom: 12, center: [116.397, 39.908] });
  renderFixedMarkers();
  renderListingMarkers();
  fitAll();
}
function renderFixedMarkers() {
  if (!map) return;
  if (schoolMarker) { schoolMarker.setMap(null); schoolMarker = null; }
  if (companyMarker) { companyMarker.setMap(null); companyMarker = null; }
  const defs = [
    { k: 'school', label: '🎓 学校', cls: 'mk-school' },
    { k: 'company', label: '🏢 公司', cls: 'mk-company' }
  ];
  for (const d of defs) {
    const info = settings[d.k];
    if (info.lng == null) continue;
    const el = document.createElement('div');
    el.className = 'mk mk-fixed ' + d.cls;
    el.textContent = d.label;
    const m = new AMap.Marker({ position: [info.lng, info.lat], content: el, anchor: 'center' });
    m.setMap(map);
    if (d.k === 'school') schoolMarker = m; else companyMarker = m;
  }
}
function renderListingMarkers() {
  if (!map) return;
  listingMarkers.forEach(o => o.marker.setMap(null));
  listingMarkers = [];
  // 同一位置（约10米网格）的房源合并为一个标记，避免互相遮挡
  const groups = {};
  for (const l of listings) {
    if (l.lng == null) continue;
    const key = l.lng.toFixed(4) + ',' + l.lat.toFixed(4);
    (groups[key] = groups[key] || []).push(l);
  }
  for (const key of Object.keys(groups)) {
    const g = groups[key];
    const el = document.createElement('div');
    el.className = 'mk mk-price';
    if (g.length === 1) {
      const l = g[0];
      el.textContent = l.price ? '¥' + l.price : '面议';
      const m = new AMap.Marker({ position: [l.lng, l.lat], content: el, anchor: 'bottom-center' });
      m.on('click', () => showMapCard(l));
      m.setMap(map);
      listingMarkers.push({ marker: m, id: l.id });
    } else {
      const prices = g.map(x => x.price).filter(p => p != null);
      el.textContent = (prices.length ? '¥' + Math.min.apply(null, prices) + '起 · ' : '') + g.length + '套';
      const m = new AMap.Marker({ position: [g[0].lng, g[0].lat], content: el, anchor: 'bottom-center' });
      m.on('click', () => showMultiCard(g));
      m.setMap(map);
      listingMarkers.push({ marker: m, id: 'group-' + key });
    }
  }
}
function fitAll() {
  if (!map) return;
  const pts = [];
  if (settings.school.lng != null) pts.push([settings.school.lng, settings.school.lat]);
  if (settings.company.lng != null) pts.push([settings.company.lng, settings.company.lat]);
  listings.forEach(l => { if (l.lng != null) pts.push([l.lng, l.lat]); });
  if (pts.length) map.setFitView(null, false, [80, 60, 140, 60]);
}
function showMapCard(l) {
  const c = $('#map-card');
  const cm = l.commute || {};
  const s = cm.school || {}, co = cm.company || {};
  c.innerHTML =
    '<h3>' + (l.price ? '¥' + esc(l.price) + '/月' : '价格面议') + (l.area ? ' · ' + esc(l.area) + '㎡' : '') + '</h3>' +
    '<div class="sub">' + esc(l.address) + '</div>' +
    '<div class="commute">🏢 🛵' + fmtMin(co.ebike) + ' 🚴' + fmtMin(co.ride) + ' 🚶' + fmtMin(co.walk) + '　' +
    '🎓 🛵' + fmtMin(s.ebike) + ' 🚴' + fmtMin(s.ride) + ' 🚶' + fmtMin(s.walk) + '</div>' +
    '<div class="row"><button class="primary" data-act="detail" data-id="' + l.id + '">查看详情</button>' +
    '<button data-act="close">关闭</button></div>';
  c.classList.remove('hidden');
}
function showMultiCard(group) {
  const c = $('#map-card');
  const sorted = group.slice().sort((a, b) => (a.price || Infinity) - (b.price || Infinity));
  let html = '<h3>这个位置共 ' + group.length + ' 套房源</h3><div class="mc-list">';
  sorted.forEach(l => {
    const co = (l.commute && l.commute.company) || {};
    html += '<div class="mc-item" data-id="' + l.id + '">' +
      '<b>' + (l.price ? '¥' + esc(l.price) : '面议') + '</b>' +
      '<span class="mc-meta">' + (l.area ? esc(l.area) + '㎡' : '') + (l.orient ? ' · ' + esc(l.orient) : '') + '</span>' +
      '<span class="mc-commute">🛵 ' + fmtMin(bestCommute(co)) + '</span>' +
      '</div>';
  });
  html += '</div><div class="row"><button data-act="close">关闭</button></div>';
  c.innerHTML = html;
  c.classList.remove('hidden');
}
// 卡片内按钮 / 列表项统一走事件委托
$('#map-card').addEventListener('click', e => {
  const actBtn = e.target.closest('[data-act]');
  if (actBtn) {
    if (actBtn.dataset.act === 'close') $('#map-card').classList.add('hidden');
    else if (actBtn.dataset.act === 'detail') openDetail(actBtn.dataset.id);
    return;
  }
  const item = e.target.closest('.mc-item');
  if (item) openDetail(item.dataset.id);
});

$('#btn-locate').onclick = () => {
  if (!amapLoaded) return toast('请先配置高德 Key');
  const geo = new AMap.Geolocation();
  geo.getCurrentPosition((st, rs) => {
    if (st === 'complete' && rs.position) {
      map.setZoomAndCenter(15, [rs.position.lng, rs.position.lat]);
    } else {
      toast('定位失败，请检查定位权限');
    }
  });
};

/* ---- 地图地点搜索 ---- */
let searchMarker = null;
let msTimer = null;

$('#ms-input').addEventListener('input', () => {
  const kw = $('#ms-input').value.trim();
  clearTimeout(msTimer);
  if (!kw || !amapLoaded) { $('#ms-suggest').classList.add('hidden'); return; }
  msTimer = setTimeout(() => {
    const AC = AMap.AutoComplete || AMap.Autocomplete;
    new AC({ city: '北京', citylimit: true }).search(kw, (st, rs) => {
      const box = $('#ms-suggest');
      if (st !== 'complete' || !rs.tips || !rs.tips.length) { box.classList.add('hidden'); return; }
      box.innerHTML = '';
      rs.tips.slice(0, 6).forEach(tip => {
        const div = document.createElement('div');
        div.className = 'tip';
        div.innerHTML = esc(tip.name) + ' <span class="dist">' + esc(tip.district || '') + '</span>';
        div.onclick = () => pickSearchTip(tip);
        box.appendChild(div);
      });
      box.classList.remove('hidden');
    });
  }, 300);
});
async function pickSearchTip(tip) {
  $('#ms-suggest').classList.add('hidden');
  $('#ms-input').value = tip.name;
  let loc = (tip.location && tip.location.lng)
    ? { lng: tip.location.lng, lat: tip.location.lat }
    : null;
  if (!loc) {
    try { loc = await geocodeAddress(tip.name); }
    catch (e) { toast('该地点定位失败，换个写法试试'); return; }
  }
  clearSearchMarker();
  const el = document.createElement('div');
  el.className = 'mk mk-searchpin';
  el.textContent = '📍';
  searchMarker = new AMap.Marker({ position: [loc.lng, loc.lat], content: el, anchor: 'bottom-center' });
  searchMarker.setMap(map);
  map.setZoomAndCenter(16, [loc.lng, loc.lat]);
  $('#ms-clear').style.display = 'block';
}
function clearSearchMarker() {
  if (searchMarker) { searchMarker.setMap(null); searchMarker = null; }
}
$('#ms-clear').onclick = () => {
  clearSearchMarker();
  $('#ms-input').value = '';
  $('#ms-clear').style.display = 'none';
};
// 点击搜索框以外区域时收起联想
document.addEventListener('click', e => {
  if (!e.target.closest('#map-search')) $('#ms-suggest').classList.add('hidden');
});

/* ================= 通勤重算 ================= */
async function recomputeAllCommutes() {
  for (const l of listings) {
    if (l.lng == null) continue;
    l.commute = await computeCommute(l);
    l.updatedAt = Date.now();
    await dbPut('listings', l);
  }
  renderList();
}

/* ================= 列表 ================= */
const SORTERS = {
  schoolNear: (a, b) => {
    const d = distToSchool(a) - distToSchool(b);
    if (d !== 0) return d;
    return (a.price || Infinity) - (b.price || Infinity); // 同小区按价格排
  },
  new: (a, b) => b.createdAt - a.createdAt,
  priceAsc: (a, b) => (a.price || Infinity) - (b.price || Infinity),
  priceDesc: (a, b) => (b.price || 0) - (a.price || 0),
  areaDesc: (a, b) => (b.area || 0) - (a.area || 0)
};
function distToSchool(l) {
  const s = settings.school;
  if (s.lng == null || l.lng == null) return Infinity;
  return haversine(l.lat, l.lng, s.lat, s.lng);
}
function haversine(lat1, lng1, lat2, lng2) {
  const R = 6371000, rad = Math.PI / 180;
  const dLat = (lat2 - lat1) * rad, dLng = (lng2 - lng1) * rad;
  const a = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * rad) * Math.cos(lat2 * rad) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
  return R * 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
}
// 卡片上展示的通勤时间：优先电动车，其次自行车、步行
function bestCommute(c) {
  if (!c) return null;
  if (c.ebike != null) return c.ebike;
  if (c.ride != null) return c.ride;
  return c.walk != null ? c.walk : null;
}
async function renderList() {
  const box = $('#list-cards');
  listTrack.revoke();
  const key = $('#sort-select').value || 'schoolNear';
  const arr = listings.slice().sort(SORTERS[key] || SORTERS.new);
  if (!arr.length) {
    box.innerHTML = '<div class="empty">还没有房源<br>点底部「＋」添加第一套吧</div>';
    return;
  }
  box.innerHTML = arr.map(l => {
    const c = l.commute || {};
    const co = c.company || {}, s = c.school || {};
    return '<div class="card" data-id="' + l.id + '">' +
      '<div class="thumb" data-thumb="' + l.id + '">🏠</div>' +
      '<div class="info">' +
        '<div class="price">' + (l.price ? '¥' + esc(l.price) + ' <small>元/月</small>' : '<small>价格面议</small>') + '</div>' +
        '<div class="addr">' + esc(l.address) + '</div>' +
        '<div class="meta">' +
          (l.area ? esc(l.area) + '㎡ · ' : '') +
          (l.orient ? esc(l.orient) + ' · ' : '') +
          (l.floor ? esc(l.floor) + '层' : '') +
        '</div>' +
        '<div class="commute">🏢 ' + fmtMin(bestCommute(co)) +
        ' · 🎓 ' + fmtMin(bestCommute(s)) + '</div>' +
      '</div></div>';
  }).join('');
  $$('#list-cards .card').forEach(card => {
    card.onclick = () => openDetail(card.dataset.id);
  });
  // 异步填缩略图
  for (const l of arr) {
    const photos = await dbPhotosOf(l.id);
    if (!photos.length) continue;
    const holder = document.querySelector('[data-thumb="' + l.id + '"]');
    if (!holder) continue;
    photos.sort((a, b) => a.ts - b.ts);
    const img = document.createElement('img');
    img.src = listTrack.url(URL.createObjectURL(photos[0].blob));
    holder.innerHTML = '';
    holder.appendChild(img);
  }
}
$('#sort-select').onchange = renderList;

/* ================= 添加 / 编辑表单 ================= */
let formCoords = null; // {lng,lat} 地址解析结果

function resetForm() {
  editingId = null;
  formCoords = null;
  pendingFiles = { agent: [], field: [] };
  formTrack.revoke();
  ['f-address', 'f-price', 'f-area', 'f-floor', 'f-agent', 'f-agentphone', 'f-remark'].forEach(id => { $('#' + id).value = ''; });
  $('#f-orient').value = '';
  $('#addr-status').textContent = '';
  $('#prev-agent').innerHTML = '';
  $('#prev-field').innerHTML = '';
  $('#form-title').textContent = '添加房源';
  $('#btn-save-listing').textContent = '保存房源';
  $('#btn-cancel-edit').style.display = 'none';
  hideSuggest();
}
$('#btn-cancel-edit').onclick = () => { resetForm(); switchView('map'); };

function fillForm(l) {
  editingId = l.id;
  formTrack.revoke();
  formCoords = (l.lng != null) ? { lng: l.lng, lat: l.lat } : null;
  $('#f-address').value = l.address || '';
  $('#f-price').value = l.price || '';
  $('#f-area').value = l.area || '';
  $('#f-orient').value = l.orient || '';
  $('#f-floor').value = l.floor || '';
  $('#f-agent').value = l.agent || '';
  $('#f-agentphone').value = l.agentPhone || '';
  $('#f-remark').value = l.remark || '';
  $('#addr-status').textContent = formCoords ? '✓ 已定位' : '';
  $('#form-title').textContent = '编辑房源';
  $('#btn-save-listing').textContent = '保存修改';
  $('#btn-cancel-edit').style.display = 'block';
  pendingFiles = { agent: [], field: [] };
  renderExistingPhotos(l.id);
}

async function renderExistingPhotos(listingId) {
  const photos = await dbPhotosOf(listingId);
  for (const kind of ['agent', 'field']) {
    const box = $('#prev-' + kind);
    box.innerHTML = '';
    photos.filter(p => p.kind === kind).forEach(p => {
      const url = formTrack.url(URL.createObjectURL(p.blob));
      const div = document.createElement('div');
      div.className = 'ph';
      div.innerHTML = '<img src="' + url + '"><button class="del" data-pid="' + p.id + '">×</button>';
      box.appendChild(div);
    });
  }
  $$('#prev-agent .del, #prev-field .del').forEach(btn => {
    btn.onclick = async () => {
      await dbDel('photos', btn.dataset.pid);
      toast('照片已删除');
      renderExistingPhotos(listingId);
    };
  });
}

/* 地址联想 */
let suggestTimer = null;
$('#f-address').addEventListener('input', () => {
  formCoords = null;
  $('#addr-status').textContent = '';
  const kw = $('#f-address').value.trim();
  clearTimeout(suggestTimer);
  if (!kw || !amapLoaded) { hideSuggest(); return; }
  suggestTimer = setTimeout(() => {
    const AC = AMap.AutoComplete || AMap.Autocomplete;
    new AC({ city: '北京', citylimit: true }).search(kw, (st, rs) => {
      if (st !== 'complete' || !rs.tips || !rs.tips.length) { hideSuggest(); return; }
      const box = $('#addr-suggest');
      box.innerHTML = '';
      rs.tips.slice(0, 6).forEach(tip => {
        const div = document.createElement('div');
        div.className = 'tip';
        div.innerHTML = esc(tip.name) + ' <span class="dist">' + esc(tip.district || '') + '</span>';
        div.onclick = () => {
          $('#f-address').value = tip.name + (tip.district ? '（' + tip.district + '）' : '');
          if (tip.location && tip.location.lng) {
            formCoords = { lng: tip.location.lng, lat: tip.location.lat };
            $('#addr-status').textContent = '✓ 已定位：' + (tip.address || tip.name);
          }
          hideSuggest();
        };
        box.appendChild(div);
      });
      box.classList.remove('hidden');
    });
  }, 300);
});
function hideSuggest() { $('#addr-suggest').classList.add('hidden'); }
document.addEventListener('click', e => {
  if (!e.target.closest('.addr-wrap')) hideSuggest();
});

/* 照片选择与预览 */
function bindPhotoInput(inputId, kind) {
  $('#' + inputId).addEventListener('change', e => {
    const files = Array.from(e.target.files || []);
    files.forEach(f => pendingFiles[kind].push(f));
    e.target.value = '';
    renderPendingPhotos(kind);
  });
}
function renderPendingPhotos(kind) {
  const box = $('#prev-' + kind);
  // 保留已存在的（编辑模式下由 renderExistingPhotos 渲染的）节点，只重画 pending
  box.querySelectorAll('.ph.pending').forEach(n => n.remove());
  pendingFiles[kind].forEach((f, i) => {
    const url = formTrack.url(URL.createObjectURL(f));
    const div = document.createElement('div');
    div.className = 'ph pending';
    div.innerHTML = '<img src="' + url + '"><button class="del">×</button>';
    div.querySelector('.del').onclick = () => {
      pendingFiles[kind].splice(i, 1);
      renderPendingPhotos(kind);
    };
    box.appendChild(div);
  });
}
bindPhotoInput('f-photos-agent', 'agent');
bindPhotoInput('f-photos-field', 'field');

async function compressImage(file) {
  let bmp;
  try { bmp = await createImageBitmap(file); }
  catch (e) {
    bmp = await new Promise((res, rej) => {
      const img = new Image();
      img.onload = () => res(img);
      img.onerror = rej;
      img.src = URL.createObjectURL(file);
    });
  }
  const MAX = 1600;
  const scale = Math.min(1, MAX / Math.max(bmp.width, bmp.height));
  const w = Math.max(1, Math.round(bmp.width * scale));
  const h = Math.max(1, Math.round(bmp.height * scale));
  const c = document.createElement('canvas');
  c.width = w; c.height = h;
  c.getContext('2d').drawImage(bmp, 0, 0, w, h);
  return new Promise(res => c.toBlob(b => res(b || file), 'image/jpeg', 0.82));
}

$('#btn-save-listing').onclick = async () => {
  const address = $('#f-address').value.trim();
  if (!address) return toast('请填写地址');
  if (!amapLoaded) return toast('请先在「设置」里配置高德 Key');
  const btn = $('#btn-save-listing');
  btn.disabled = true;
  try {
    // 1. 定位
    if (!formCoords) {
      $('#addr-status').textContent = '正在解析地址…';
      try {
        formCoords = await geocodeAddress(address);
        $('#addr-status').textContent = '✓ 已定位：' + (formCoords.formatted || address);
      } catch (e) {
        $('#addr-status').textContent = '';
        toast('地址解析失败，试试更具体的写法');
        btn.disabled = false;
        return;
      }
    }
    // 2. 组装记录
    const now = Date.now();
    let l;
    if (editingId) {
      l = listings.find(x => x.id === editingId);
      if (!l) throw new Error('lost');
    } else {
      l = { id: uid(), createdAt: now, commute: null };
      listings.push(l);
    }
    l.address = address;
    l.lng = formCoords.lng; l.lat = formCoords.lat;
    l.price = $('#f-price').value ? Number($('#f-price').value) : null;
    l.area = $('#f-area').value ? Number($('#f-area').value) : null;
    l.orient = $('#f-orient').value;
    l.floor = $('#f-floor').value.trim();
    l.agent = $('#f-agent').value.trim();
    l.agentPhone = $('#f-agentphone').value.trim();
    l.remark = $('#f-remark').value.trim();
    l.updatedAt = now;
    // 3. 保存照片
    for (const kind of ['agent', 'field']) {
      for (const f of pendingFiles[kind]) {
        const blob = await compressImage(f);
        await dbPut('photos', { id: uid(), listingId: l.id, kind: kind, blob: blob, ts: now });
      }
    }
    await dbPut('listings', l);
    const wasEditing = !!editingId;
    resetForm();
    renderListingMarkers();
    renderList();
    fitAll();
    switchView('map');
    toast(wasEditing ? '修改已保存' : '房源已添加');
  } catch (e) {
    console.error(e);
    toast('保存失败，请重试');
  } finally {
    btn.disabled = false;
  }
};

/* ================= 详情页 ================= */
async function openDetail(id) {
  const l = listings.find(x => x.id === id);
  if (!l) return;
  detailId = id;
  detailTrack.revoke();
  $('#map-card').classList.add('hidden');
  $('#d-title').textContent = l.address;
  // 照片
  const photos = await dbPhotosOf(id);
  photos.sort((a, b) => a.ts - b.ts);
  const gal = $('#d-gallery');
  if (!photos.length) {
    gal.innerHTML = '<div class="none">暂无照片</div>';
  } else {
    gal.innerHTML = '';
    const urls = [];
    photos.forEach((p, i) => {
      const url = detailTrack.url(URL.createObjectURL(p.blob));
      urls.push(url);
      const div = document.createElement('div');
      div.className = 'g';
      div.innerHTML = '<img src="' + url + '"><span class="tag">' + (p.kind === 'field' ? '实地' : '房源') + '</span>';
      div.onclick = () => openLightbox(urls, i);
      gal.appendChild(div);
    });
  }
  // 基本信息
  const rows = [
    ['面积', l.area ? l.area + ' ㎡' : '—'],
    ['朝向', l.orient || '—'],
    ['楼层', l.floor || '—'],
    ['中介', l.agent || '—'],
    ['中介电话', l.agentPhone || '—'],
    ['添加时间', new Date(l.createdAt).toLocaleDateString('zh-CN')]
  ];
  $('#d-main').innerHTML =
    '<div class="d-price">' + (l.price ? '¥' + esc(l.price) + ' <small>元/月</small>' : '<small>价格面议</small>') + '</div>' +
    '<div class="d-addr">' + esc(l.address) + '</div>' +
    '<div class="d-grid">' + rows.map(r =>
      '<div class="item"><div class="k">' + r[0] + '</div><div>' + esc(r[1]) + '</div></div>'
    ).join('') + '</div>';
  // 备注
  if (l.remark) {
    $('#d-remark-card').style.display = 'block';
    $('#d-remark').textContent = l.remark;
  } else {
    $('#d-remark-card').style.display = 'none';
  }
  renderCommuteTable(l);
  if (!$('#detail').classList.contains('open')) navPush();
  $('#detail').classList.add('open');
}
function renderCommuteTable(l) {
  const c = l.commute || { school: {}, company: {} };
  let html = '';
  if (settings.school.lng == null || settings.company.lng == null) {
    html += '<div style="font-size:12px;color:var(--danger);padding:6px 0">学校或公司尚未定位：请到「设置」页点「重新解析定位」</div>';
  }
  html += '<table class="d-commute-table"><tr><th></th>';
  MODES.forEach(m => { html += '<th>' + MODE_LABEL[m] + '</th>'; });
  html += '</tr>';
  html += '<tr><td>🏢 到公司</td>' + MODES.map(m => '<td>' + fmtMin(c.company[m]) + '</td>').join('') + '</tr>';
  html += '<tr><td>🎓 到学校</td>' + MODES.map(m => '<td>' + fmtMin(c.school[m]) + '</td>').join('') + '</tr>';
  html += '</table>';
  $('#d-commute').innerHTML = html;
}
$('#d-back').onclick = () => history.back();

/* ---- 通勤时间手动填写 ---- */
$('#d-manual').onclick = () => {
  const l = listings.find(x => x.id === detailId);
  if (!l) return;
  if (!l.commute) l.commute = { school: {}, company: {} };
  const c = l.commute;
  const val = (tk, m) => (c[tk] && c[tk][m] != null) ? c[tk][m] : '';
  let html = '<table class="d-commute-table"><tr><th></th>' +
    MODES.map(m => '<th>' + MODE_LABEL[m] + '</th>').join('') + '</tr>';
  for (const tk of ['company', 'school']) {
    html += '<tr><td>' + (tk === 'company' ? '🏢 到公司' : '🎓 到学校') + '</td>' +
      MODES.map(m =>
        '<td><input class="cm-input" type="number" inputmode="numeric" min="0" data-tk="' + tk + '" data-m="' + m +
        '" value="' + val(tk, m) + '" placeholder="—"></td>'
      ).join('') + '</tr>';
  }
  html += '</table>' +
    '<div style="display:flex;gap:10px;margin-top:10px">' +
    '<button id="cm-save" class="btn-primary" style="flex:1;padding:10px 0">保存</button>' +
    '<button id="cm-cancel" class="btn-plain" style="flex:1;margin-top:0;padding:10px 0">取消</button></div>' +
    '<div style="font-size:12px;color:var(--muted);margin-top:6px">单位：分钟。可对照高德地图 App 的路线规划填写，留空表示未知。</div>';
  $('#d-commute').innerHTML = html;
  $('#cm-save').onclick = async () => {
    $$('.cm-input').forEach(inp => {
      const tk = inp.dataset.tk, m = inp.dataset.m;
      if (!l.commute[tk]) l.commute[tk] = {};
      const v = inp.value.trim();
      l.commute[tk][m] = v === '' ? null : Math.max(0, Math.round(Number(v)));
    });
    l.updatedAt = Date.now();
    await dbPut('listings', l);
    renderCommuteTable(l);
    renderList();
    toast('通勤时间已保存');
  };
  $('#cm-cancel').onclick = () => renderCommuteTable(l);
};

/* ================= 灯箱（左右滑动 / 双指缩放 / 双击放大） ================= */
let lbUrls = [], lbIndex = 0;
let lbScale = 1, lbX = 0, lbY = 0;

function openLightbox(urls, idx) {
  lbUrls = urls;
  lbIndex = idx;
  if ($('#lightbox').classList.contains('hidden')) navPush();
  $('#lightbox').classList.remove('hidden');
  showLb();
}
function showLb() {
  $('#lb-img').src = lbUrls[lbIndex];
  $('#lb-counter').textContent = (lbIndex + 1) + ' / ' + lbUrls.length;
  const multi = lbUrls.length > 1;
  $('#lb-prev').style.display = multi ? 'flex' : 'none';
  $('#lb-next').style.display = multi ? 'flex' : 'none';
  lbReset();
}
function lbReset() { lbScale = 1; lbX = 0; lbY = 0; lbApply(true); }
function lbApply(anim) {
  const img = $('#lb-img');
  img.classList.toggle('noanim', !anim);
  img.style.transform = 'translate(' + lbX + 'px,' + lbY + 'px) scale(' + lbScale + ')';
}
function lbClamp() {
  const img = $('#lb-img');
  const mx = (lbScale - 1) * img.offsetWidth / 2;
  const my = (lbScale - 1) * img.offsetHeight / 2;
  lbX = Math.max(-mx, Math.min(mx, lbX));
  lbY = Math.max(-my, Math.min(my, lbY));
}
function lbNav(d) {
  if (lbUrls.length < 2) return;
  lbIndex = (lbIndex + d + lbUrls.length) % lbUrls.length;
  showLb();
}
$('#lb-close').onclick = () => history.back();
$('#lb-prev').onclick = e => { e.stopPropagation(); lbNav(-1); };
$('#lb-next').onclick = e => { e.stopPropagation(); lbNav(1); };
$('#lightbox').onclick = e => {
  if (e.target.id === 'lightbox') history.back(); // 点空白处关闭
};
$('#lightbox').addEventListener('wheel', e => {
  e.preventDefault();
  lbScale = Math.max(1, Math.min(4, lbScale * (e.deltaY < 0 ? 1.15 : 0.87)));
  lbClamp();
  lbApply(false);
}, { passive: false });

(function bindLightboxTouch() {
  const lb = $('#lightbox');
  let t1 = null;      // 单指起点
  let pinch = null;   // 双指 {d0, s0}
  let lastTap = 0;
  let moved = false;

  lb.addEventListener('touchstart', e => {
    if (e.touches.length === 1) {
      t1 = { x: e.touches[0].clientX, y: e.touches[0].clientY };
      moved = false;
    } else if (e.touches.length === 2) {
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      pinch = { d0: Math.hypot(dx, dy), s0: lbScale };
      t1 = null;
    }
  }, { passive: true });

  lb.addEventListener('touchmove', e => {
    if (e.touches.length === 2 && pinch) {
      e.preventDefault();
      const dx = e.touches[0].clientX - e.touches[1].clientX;
      const dy = e.touches[0].clientY - e.touches[1].clientY;
      lbScale = Math.max(1, Math.min(4, pinch.s0 * Math.hypot(dx, dy) / pinch.d0));
      lbClamp();
      lbApply(false);
    } else if (e.touches.length === 1 && t1) {
      const dx = e.touches[0].clientX - t1.x;
      const dy = e.touches[0].clientY - t1.y;
      if (lbScale > 1) {
        e.preventDefault();
        lbX += dx; lbY += dy;
        t1 = { x: e.touches[0].clientX, y: e.touches[0].clientY };
        lbClamp();
        lbApply(false);
      } else if (Math.abs(dx) > 8 || Math.abs(dy) > 8) {
        moved = true;
      }
    }
  }, { passive: false });

  lb.addEventListener('touchend', e => {
    if (pinch) {
      if (e.touches.length < 2) {
        pinch = null;
        if (lbScale <= 1.05) lbReset(); else lbApply(true);
      }
      return;
    }
    if (t1 && e.changedTouches.length) {
      const dx = e.changedTouches[0].clientX - t1.x;
      const dy = e.changedTouches[0].clientY - t1.y;
      if (lbScale === 1 && Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy)) {
        lbNav(dx < 0 ? 1 : -1);           // 左右滑动切换
      } else if (!moved) {
        const now = Date.now();
        if (now - lastTap < 300) {        // 双击：放大 / 还原
          if (lbScale === 1) { lbScale = 2.5; lbX = 0; lbY = 0; lbApply(true); }
          else lbReset();
          lastTap = 0;
        } else {
          lastTap = now;
        }
      }
      t1 = null;
    }
  });
})();

$('#d-edit').onclick = () => {
  const l = listings.find(x => x.id === detailId);
  if (!l) return;
  history.back(); // 关闭详情页（由 popstate 统一处理）
  fillForm(l);
  switchView('add');
};
$('#d-delete').onclick = async () => {
  const l = listings.find(x => x.id === detailId);
  if (!l) return;
  if (!confirm('确定删除这套房源及其全部照片？')) return;
  const photos = await dbPhotosOf(l.id);
  for (const p of photos) await dbDel('photos', p.id);
  await dbDel('listings', l.id);
  listings = listings.filter(x => x.id !== l.id);
  renderListingMarkers();
  renderList();
  toast('已删除');
  history.back(); // 关闭详情页
};

/* ================= 设置页 ================= */
function renderPlaceStatus() {
  const el = $('#place-status');
  if (!el) return;
  el.innerHTML =
    (settings.school.lng != null ? '🎓 学校：已定位' : '🎓 学校：<b style="color:var(--danger)">未定位</b>') +
    '　　' +
    (settings.company.lng != null ? '🏢 公司：已定位' : '🏢 公司：<b style="color:var(--danger)">未定位</b>');
}
function fillSettingsForm() {
  $('#set-key').value = settings.key || '';
  $('#set-code').value = settings.code || '';
  $('#set-school').value = settings.school.address || '';
  $('#set-company').value = settings.company.address || '';
  renderPlaceStatus();
  const v = $('#app-version');
  if (v) v.textContent = '版本 ' + APP_VERSION;
}
$('#set-save').onclick = async () => {
  const newKey = $('#set-key').value.trim();
  const newCode = $('#set-code').value.trim();
  const changed = (newKey !== settings.key || newCode !== settings.code);
  settings.key = newKey;
  settings.code = newCode;
  saveSettings();
  const st = $('#set-status');
  // 高德 JS API 的 Key 在脚本加载后无法热更换，只能整页重载
  if (changed && window.AMap) {
    st.style.color = 'var(--muted)';
    st.textContent = '已保存，正在重新加载…';
    setTimeout(() => location.reload(), 600);
    return;
  }
  st.style.color = 'var(--muted)';
  st.textContent = '正在连接高德地图…';
  try {
    await loadAmap();
    amapLoaded = true;
    await geocodeAddress('北京大学'); // 试调用一次，确认 Key 真正可用
    await afterAmapReady();
    st.style.color = '#0e9f6e';
    st.textContent = '✓ 连接成功，地图功能已就绪';
  } catch (e) {
    st.style.color = 'var(--danger)';
    st.textContent = '连接失败：请检查 Key 和安全密钥是否正确、服务平台是否为「Web端（JS API）」';
  }
};
$('#set-geo').onclick = async () => {
  if (!amapLoaded) return toast('请先保存并连接高德 Key');
  settings.school.address = $('#set-school').value.trim() || settings.school.address;
  settings.company.address = $('#set-company').value.trim() || settings.company.address;
  toast('正在解析学校 / 公司地址…');
  let ok = true;
  for (const k of ['school', 'company']) {
    try {
      const r = await geocodeAddress(settings[k].address);
      settings[k].lng = r.lng; settings[k].lat = r.lat;
    } catch (e) {
      ok = false;
      toast((k === 'school' ? '学校' : '公司') + '地址解析失败，试试更具体的写法');
    }
  }
  saveSettings();
  renderPlaceStatus();
  renderFixedMarkers();
  fitAll();
  if (ok) toast('定位成功');
};

/* 导出 / 导入 / 清空 */
$('#btn-export').onclick = async () => {
  toast('正在打包数据…');
  const ls = await dbAll('listings');
  const ps = await dbAll('photos');
  const photosOut = [];
  for (const p of ps) {
    photosOut.push({
      id: p.id, listingId: p.listingId, kind: p.kind, ts: p.ts,
      dataUrl: await blobToDataURL(p.blob)
    });
  }
  const payload = {
    app: 'zufang', version: 1, exportedAt: Date.now(),
    places: { school: settings.school, company: settings.company },
    listings: ls, photos: photosOut
  };
  const blob = new Blob([JSON.stringify(payload)], { type: 'application/json' });
  const a = document.createElement('a');
  const d = new Date();
  const pad = n => String(n).padStart(2, '0');
  a.href = URL.createObjectURL(blob);
  a.download = '租房数据-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '.json';
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(a.href), 5000);
  toast('已导出 ' + ls.length + ' 套房源、' + ps.length + ' 张照片');
};
$('#import-file').addEventListener('change', async e => {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (!file) return;
  try {
    const payload = JSON.parse(await file.text());
    if (!payload || payload.app !== 'zufang') throw new Error('bad');
    const idMap = {};
    for (const l of (payload.listings || [])) {
      let nid = l.id;
      if (listings.some(x => x.id === nid)) nid = uid();
      idMap[l.id] = nid;
      l.id = nid;
      await dbPut('listings', l);
      if (!listings.some(x => x.id === nid)) listings.push(l);
    }
    let nPhoto = 0;
    for (const p of (payload.photos || [])) {
      const blob = await (await fetch(p.dataUrl)).blob();
      await dbPut('photos', {
        id: uid(), listingId: idMap[p.listingId] || p.listingId,
        kind: p.kind === 'field' ? 'field' : 'agent', blob: blob, ts: p.ts || Date.now()
      });
      nPhoto++;
    }
    renderListingMarkers();
    renderList();
    fitAll();
    toast('导入完成：' + (payload.listings || []).length + ' 套房源、' + nPhoto + ' 张照片');
  } catch (err) {
    toast('导入失败：文件格式不正确');
  }
});
$('#btn-wipe').onclick = async () => {
  if (!confirm('确定清空全部房源和照片？此操作不可恢复！')) return;
  if (!confirm('再确认一次：真的要删除所有数据吗？')) return;
  await dbClear();
  listings = [];
  renderListingMarkers();
  renderList();
  toast('已清空');
};

async function refreshStorageInfo() {
  try {
    const est = await navigator.storage.estimate();
    const used = ((est.usage || 0) / 1024 / 1024).toFixed(1);
    const quota = ((est.quota || 0) / 1024 / 1024 / 1024).toFixed(1);
    $('#storage-info').textContent = '已使用约 ' + used + ' MB，浏览器配额约 ' + quota + ' GB（照片已自动压缩）';
  } catch (e) {
    $('#storage-info').textContent = '无法统计存储用量';
  }
}

/* ================= 视图切换 ================= */
function switchView(name) {
  $$('.view').forEach(v => v.classList.toggle('active', v.id === 'view-' + name));
  $$('.tab').forEach(t => t.classList.toggle('active', t.dataset.view === name));
  if (name === 'map' && map) setTimeout(() => map.resize(), 60);
  if (name === 'list') renderList();
  if (name === 'settings') { refreshStorageInfo(); renderPlaceStatus(); }
  if (name === 'add' && !editingId) { /* 保留表单中已填内容 */ }
}
$$('.tab').forEach(t => { t.onclick = () => switchView(t.dataset.view); });

/* ================= 返回手势支持（左滑/右滑只返回上一级） ================= */
// 打开详情页、灯箱时向历史栈推入一层；返回手势触发 popstate 时只关闭最上层
function navPush() {
  try { history.pushState({ z: Date.now() }, ''); } catch (e) {}
}
window.addEventListener('popstate', () => {
  if (!$('#lightbox').classList.contains('hidden')) {
    $('#lightbox').classList.add('hidden');
  } else if ($('#detail').classList.contains('open')) {
    $('#detail').classList.remove('open');
    detailId = null;
  }
});

/* ================= 启动 ================= */
async function afterAmapReady() {
  // 确保学校 / 公司坐标存在
  for (const k of ['school', 'company']) {
    if (settings[k].lng == null) {
      try {
        const r = await geocodeAddress(settings[k].address);
        settings[k].lng = r.lng; settings[k].lat = r.lat;
      } catch (e) { /* 留空，用户可在设置里修正 */ }
    }
  }
  saveSettings();
  initMap();
  renderFixedMarkers();
  renderPlaceStatus();
  renderListingMarkers();
  fitAll();
  if (settings.school.lng == null || settings.company.lng == null) {
    toast('学校或公司定位失败：请到「设置」页检查地址后点「重新解析定位」', 3500);
  }
}

/* ================= 自动更新检测 ================= */
// 打开时对比服务器版本，发现新版则清缓存自动刷新（不影响本地房源数据）
async function checkUpdate() {
  try {
    const r = await fetch('./version.json', { cache: 'no-store' });
    const j = await r.json();
    if (j && j.v && j.v !== APP_VERSION) {
      // 同一版本只尝试一次，防止异常情况下反复刷新
      if (localStorage.getItem('zf_update_tried') === j.v) return;
      localStorage.setItem('zf_update_tried', j.v);
      toast('发现新版本 ' + j.v + '，正在自动更新…', 3000);
      if (window.caches && caches.keys) {
        const keys = await caches.keys();
        await Promise.all(keys.map(k => caches.delete(k)));
      }
      setTimeout(() => location.reload(), 900);
    }
  } catch (e) { /* 离线或请求失败时忽略 */ }
}

(async function boot() {
  fillSettingsForm();
  try {
    db = await openDB();
  } catch (e) {
    toast('本地数据库打开失败，请换用系统浏览器打开');
    return;
  }
  listings = await dbAll('listings');
  renderList();
  checkUpdate();
  if (navigator.storage && navigator.storage.persist) {
    navigator.storage.persist().catch(() => {});
  }
  if ('serviceWorker' in navigator && location.protocol !== 'file:') {
    navigator.serviceWorker.register('./sw.js').catch(() => {});
  }
  if (settings.key && settings.code) {
    try {
      await loadAmap();
      amapLoaded = true;
      await afterAmapReady();
    } catch (e) {
      switchView('settings');
      const st = $('#set-status');
      st.style.color = 'var(--danger)';
      st.textContent = '高德地图加载失败，请检查 Key 配置或网络';
    }
  } else {
    switchView('settings');
    const st = $('#set-status');
    st.style.color = 'var(--muted)';
    st.textContent = '首次使用：请先填入高德 Key 和安全密钥';
  }
})();
