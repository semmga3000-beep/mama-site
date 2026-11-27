const express = require('express');
const { MongoClient } = require('mongodb');
const app = express();
app.use(express.json({ limit: '8mb' }));
app.use(express.static('public'));

const PASS = process.env.ADMIN_PASSWORD;
let col;
const empty = { contacts: {}, banners: [], shops: [] };
const getData = async () => (await col.findOne({ _id: 'main' })) || empty;

// ---- Ozon ----
async function ozon(s, path, body) {
  const r = await fetch('https://api-seller.ozon.ru' + path, {
    method: 'POST',
    headers: { 'Client-Id': s.clientId, 'Api-Key': s.apiKey, 'Content-Type': 'application/json' },
    body: JSON.stringify(body)
  });
  if (!r.ok) throw new Error(s.name + ': Ozon ответил ' + r.status);
  return r.json();
}
async function shopProducts(s) {
  let ids = [], last = '', r;
  do {
    r = await ozon(s, '/v3/product/list', { filter: { visibility: 'VISIBLE' }, last_id: last, limit: 1000 });
    ids.push(...r.result.items.map(i => i.product_id));
    last = r.result.last_id;
  } while (r.result.items.length === 1000 && last);
  const out = [];
  for (let i = 0; i < ids.length; i += 1000) {
    const info = await ozon(s, '/v3/product/info/list', { product_id: ids.slice(i, i + 1000) });
    for (const it of info.items || info.result?.items || []) {
      const img = Array.isArray(it.primary_image) ? it.primary_image[0] : it.primary_image || (it.images || [])[0];
      const sku = it.sku || it.sources?.[0]?.sku || it.fbo_sku || it.fbs_sku;
      out.push({ id: it.id, shopIdx: s._i, shop: s.name, name: it.name, price: it.price, img, url: sku ? 'https://www.ozon.ru/product/' + sku : s.link });
    }
  }
  return out;
}
let cache = { t: 0, items: [], errors: [] };
async function products(force) {
  if (!force && Date.now() - cache.t < 30 * 60 * 1000) return cache;
  const d = await getData(), items = [], errors = [];
  for (const [i, s] of d.shops.entries()) {
    s._i = i;
    try { items.push(...await shopProducts(s)); } catch (e) { errors.push(e.message); }
  }
  return (cache = { t: Date.now(), items, errors });
}

// ---- Публичный сайт ----
app.get('/api/public', async (req, res) => {
  const d = await getData(), p = await products();
  res.json({ contacts: d.contacts, banners: d.banners, shops: d.shops.map(s => ({ name: s.name, link: s.link })), products: p.items });
});

const descCache = {};
app.get('/api/desc', async (req, res) => {
  const k = req.query.shop + ':' + req.query.id;
  if (descCache[k] === undefined) {
    try {
      const s = (await getData()).shops[+req.query.shop];
      const r = await ozon(s, '/v1/product/info/description', { product_id: +req.query.id });
      descCache[k] = (r.result && r.result.description) || '';
    } catch (e) { return res.json({ text: '' }); }
  }
  res.json({ text: descCache[k] });
});

// ---- Админка ----
app.set('trust proxy', 1);
const fails = {};
const crypto = require('crypto');
const same = (a, b) => { a = Buffer.from(String(a || '')); b = Buffer.from(String(b || '')); return a.length === b.length && crypto.timingSafeEqual(a, b); };
const auth = (req, res, next) => {
  const f = fails[req.ip] || { n: 0, t: 0 };
  if (f.n >= 5 && Date.now() - f.t < 15 * 60 * 1000) return res.status(429).json({ error: 'Слишком много попыток. Подождите 15 минут' });
  if (PASS && same(req.get('x-pass'), PASS)) { delete fails[req.ip]; return next(); }
  fails[req.ip] = { n: f.n + 1, t: Date.now() };
  res.status(401).json({ error: 'Неверный пароль' });
};
const HIDE = '••••••';
app.get('/api/admin', auth, async (req, res) => {
  const d = await getData();
  res.json({ ...d, shops: d.shops.map(s => ({ ...s, apiKey: s.apiKey ? HIDE : '' })) });
});
app.post('/api/admin', auth, async (req, res) => {
  const old = await getData(), b = req.body;
  const shops = (b.shops || []).map(s => ({ ...s, apiKey: s.apiKey === HIDE ? (old.shops.find(o => o.clientId === s.clientId) || {}).apiKey : s.apiKey }));
  await col.updateOne({ _id: 'main' }, { $set: { contacts: b.contacts || {}, banners: b.banners || [], shops } }, { upsert: true });
  const p = await products(true);
  res.json({ ok: true, count: p.items.length, errors: p.errors });
});

MongoClient.connect(process.env.MONGODB_URI).then(c => {
  col = c.db('mama').collection('site');
  app.listen(process.env.PORT || 3000, () => console.log('Сайт запущен'));
});
