const express = require('express');
const Database = require('better-sqlite3');
const cheerio = require('cheerio');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

const PORT = process.env.PORT || 3000;
const ADMIN_PASSWORD = process.env.ADMIN_PASSWORD;
if (!ADMIN_PASSWORD) { console.error('Set the ADMIN_PASSWORD environment variable.'); process.exit(1); }
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, 'recipes.db'));
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS recipes (
  id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, description TEXT, image TEXT, source_url TEXT,
  category TEXT, time_minutes INTEGER, servings TEXT, ingredients TEXT, steps TEXT,
  status TEXT DEFAULT 'pending', likes INTEGER DEFAULT 0, created_at INTEGER);
CREATE TABLE IF NOT EXISTS edits (
  id INTEGER PRIMARY KEY AUTOINCREMENT, recipe_id INTEGER, data TEXT, created_at INTEGER);
CREATE TABLE IF NOT EXISTS likes (
  recipe_id INTEGER, client_id TEXT, PRIMARY KEY (recipe_id, client_id));
`);

const CATS = ['Breakfast', 'Lunch', 'Dinner', 'Dessert', 'Snack', 'Side', 'Drink', 'Other'];
const str = (v, n) => String(v ?? '').trim().slice(0, n);
const list = (v, n) => (Array.isArray(v) ? v : String(v || '').split('\n')).map(s => str(s, 1000)).filter(Boolean).slice(0, n);
const url = v => (/^https?:\/\//i.test(String(v || '').trim()) ? str(v, 2000) : '');

function clean(b) {
  const r = {
    title: str(b.title, 150), description: str(b.description, 600), image: url(b.image), source_url: url(b.source_url),
    category: CATS.includes(b.category) ? b.category : 'Other',
    time_minutes: Math.max(0, Math.min(2880, parseInt(b.time_minutes) || 0)),
    servings: str(b.servings, 40), ingredients: list(b.ingredients, 80), steps: list(b.steps, 60),
  };
  if (!r.title || !r.ingredients.length || !r.steps.length) throw new Error('Title, ingredients and steps are required.');
  return r;
}
const out = r => ({ ...r, ingredients: JSON.parse(r.ingredients), steps: JSON.parse(r.steps) });

const hits = new Map();
const limit = (max, ms) => (req, res, next) => {
  const k = req.ip + req.path, now = Date.now();
  const a = (hits.get(k) || []).filter(t => now - t < ms);
  if (a.length >= max) return res.status(429).json({ error: 'Too many requests. Try again later.' });
  a.push(now); hits.set(k, a); next();
};
const sha = s => crypto.createHash('sha256').update(String(s)).digest();
const admin = (req, res, next) => {
  if (crypto.timingSafeEqual(sha(req.get('x-admin-password')), sha(ADMIN_PASSWORD))) return next();
  res.status(401).json({ error: 'Wrong password.' });
};
const wrap = fn => (req, res) => { try { fn(req, res); } catch (e) { res.status(400).json({ error: e.message }); } };

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '100kb' }));
app.use(express.static(path.join(__dirname, 'public')));

// ---------- Public API ----------
app.get('/api/recipes', wrap((req, res) => {
  const w = ["status='approved'"], p = [];
  if (req.query.q) { w.push('(title LIKE ? OR ingredients LIKE ?)'); const q = `%${req.query.q}%`; p.push(q, q); }
  if (CATS.includes(req.query.category)) { w.push('category=?'); p.push(req.query.category); }
  const mt = parseInt(req.query.maxTime);
  if (mt > 0) { w.push('time_minutes>0 AND time_minutes<=?'); p.push(mt); }
  const order = req.query.sort === 'new' ? 'created_at DESC' : 'likes DESC, created_at DESC';
  res.json(db.prepare(`SELECT * FROM recipes WHERE ${w.join(' AND ')} ORDER BY ${order} LIMIT 200`).all(...p).map(out));
}));

app.post('/api/recipes', limit(10, 3600e3), wrap((req, res) => {
  const r = clean(req.body);
  db.prepare(`INSERT INTO recipes (title,description,image,source_url,category,time_minutes,servings,ingredients,steps,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(r.title, r.description, r.image, r.source_url, r.category, r.time_minutes,
    r.servings, JSON.stringify(r.ingredients), JSON.stringify(r.steps), Date.now());
  res.json({ ok: true });
}));

app.post('/api/recipes/:id/edit', limit(10, 3600e3), wrap((req, res) => {
  const row = db.prepare("SELECT id FROM recipes WHERE id=? AND status='approved'").get(req.params.id);
  if (!row) throw new Error('Recipe not found.');
  db.prepare('INSERT INTO edits (recipe_id,data,created_at) VALUES (?,?,?)').run(row.id, JSON.stringify(clean(req.body)), Date.now());
  res.json({ ok: true });
}));

app.post('/api/recipes/:id/like', limit(120, 3600e3), wrap((req, res) => {
  const cid = String(req.body.clientId || '');
  if (!/^[\w-]{8,64}$/.test(cid)) throw new Error('Invalid client.');
  const id = +req.params.id;
  if (!db.prepare("SELECT 1 FROM recipes WHERE id=? AND status='approved'").get(id)) throw new Error('Recipe not found.');
  const t = db.transaction(() => {
    const del = db.prepare('DELETE FROM likes WHERE recipe_id=? AND client_id=?').run(id, cid).changes;
    if (!del) db.prepare('INSERT INTO likes VALUES (?,?)').run(id, cid);
    db.prepare('UPDATE recipes SET likes = likes + ? WHERE id=?').run(del ? -1 : 1, id);
    return !del;
  });
  const liked = t();
  res.json({ liked, likes: db.prepare('SELECT likes FROM recipes WHERE id=?').get(id).likes });
}));

// ---------- Scraper ----------
const HOSTS = ['budgetbytes.com', 'feelgoodfoodie.net', 'dinneratthezoo.com', 'recipetineats.com'];
const okHost = u => { try { const x = new URL(u); return x.protocol === 'https:' && HOSTS.some(h => x.hostname === h || x.hostname === 'www.' + h); } catch { return false; } };
const txt = s => cheerio.load(String(s), null, false).text().replace(/\s+/g, ' ').trim();
const img = x => (!x ? '' : typeof x === 'string' ? x : Array.isArray(x) ? img(x[0]) : x.url || '');
const steps = i => (!i ? [] : typeof i === 'string' ? [i] : Array.isArray(i) ? i.flatMap(steps) : i.itemListElement ? steps(i.itemListElement) : i.text ? [i.text] : i.name ? [i.name] : []);
const mins = d => { const m = /PT(?:(\d+)H)?(?:(\d+)M)?/.exec(d || ''); return m ? (+m[1] || 0) * 60 + (+m[2] || 0) : 0; };
function findRecipe(n) {
  if (!n) return null;
  if (Array.isArray(n)) { for (const x of n) { const r = findRecipe(x); if (r) return r; } return null; }
  if (typeof n === 'object') return [].concat(n['@type'] || []).includes('Recipe') ? n : findRecipe(n['@graph']);
  return null;
}
function guessCategory(c) {
  const s = [].concat(c || []).join(' ').toLowerCase();
  for (const [k, v] of [['breakfast', 'Breakfast'], ['dessert', 'Dessert'], ['snack', 'Snack'], ['appetizer', 'Snack'], ['side', 'Side'], ['drink', 'Drink'], ['beverage', 'Drink'], ['lunch', 'Lunch'], ['dinner', 'Dinner'], ['main', 'Dinner']]) if (s.includes(k)) return v;
  return 'Other';
}

app.post('/api/scrape', limit(20, 3600e3), async (req, res) => {
  try {
    const target = String(req.body.url || '').trim();
    if (!okHost(target)) throw new Error('Only recipe links from budgetbytes.com, feelgoodfoodie.net, dinneratthezoo.com and recipetineats.com can be imported.');
    const r = await fetch(target, { headers: { 'User-Agent': 'RecipeBoxImporter/1.0 (+personal recipe collection)' }, signal: AbortSignal.timeout(10000) });
    if (!okHost(r.url)) throw new Error('That link redirected to another site.');
    if (!r.ok) throw new Error(`The site returned an error (${r.status}).`);
    const $ = cheerio.load((await r.text()).slice(0, 3e6));
    let rec = null;
    $('script[type="application/ld+json"]').each((_, el) => {
      if (rec) return;
      try { rec = findRecipe(JSON.parse($(el).contents().text())); } catch {}
    });
    if (!rec) throw new Error('No recipe data found on that page. Make sure it is a single recipe page.');
    res.json({
      title: txt(rec.name || ''), description: txt(rec.description || '').slice(0, 600), image: img(rec.image),
      source_url: target, category: guessCategory(rec.recipeCategory),
      time_minutes: mins(rec.totalTime) || mins(rec.cookTime) + mins(rec.prepTime),
      servings: txt([].concat(rec.recipeYield || [])[0] || ''),
      ingredients: [].concat(rec.recipeIngredient || []).map(txt).filter(Boolean),
      steps: steps(rec.recipeInstructions).map(txt).filter(Boolean),
    });
  } catch (e) { res.status(400).json({ error: e.message }); }
});

// ---------- Admin API ----------
app.get('/api/admin/queue', admin, wrap((req, res) => {
  const edits = db.prepare('SELECT e.id, e.recipe_id, e.data, r.title AS old_title FROM edits e JOIN recipes r ON r.id=e.recipe_id ORDER BY e.id').all()
    .map(e => ({ id: e.id, recipe_id: e.recipe_id, old_title: e.old_title, data: JSON.parse(e.data) }));
  res.json({
    pending: db.prepare("SELECT * FROM recipes WHERE status='pending' ORDER BY id").all().map(out), edits,
    published: db.prepare("SELECT id,title,likes FROM recipes WHERE status='approved' ORDER BY id DESC").all(),
  });
}));
app.post('/api/admin/recipes/:id/approve', admin, wrap((req, res) => { db.prepare("UPDATE recipes SET status='approved' WHERE id=?").run(req.params.id); res.json({ ok: true }); }));
app.delete('/api/admin/recipes/:id', admin, wrap((req, res) => {
  db.prepare('DELETE FROM recipes WHERE id=?').run(req.params.id);
  db.prepare('DELETE FROM edits WHERE recipe_id=?').run(req.params.id);
  db.prepare('DELETE FROM likes WHERE recipe_id=?').run(req.params.id);
  res.json({ ok: true });
}));
app.post('/api/admin/edits/:id/approve', admin, wrap((req, res) => {
  const e = db.prepare('SELECT * FROM edits WHERE id=?').get(req.params.id);
  if (!e) throw new Error('Edit not found.');
  const r = JSON.parse(e.data);
  db.prepare('UPDATE recipes SET title=?,description=?,image=?,source_url=?,category=?,time_minutes=?,servings=?,ingredients=?,steps=? WHERE id=?')
    .run(r.title, r.description, r.image, r.source_url, r.category, r.time_minutes, r.servings, JSON.stringify(r.ingredients), JSON.stringify(r.steps), e.recipe_id);
  db.prepare('DELETE FROM edits WHERE id=?').run(e.id);
  res.json({ ok: true });
}));
app.delete('/api/admin/edits/:id', admin, wrap((req, res) => { db.prepare('DELETE FROM edits WHERE id=?').run(req.params.id); res.json({ ok: true }); }));

app.listen(PORT, () => console.log(`Recipe Box running on port ${PORT}`));
