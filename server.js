const express = require('express');
const Database = require('better-sqlite3');
const cheerio = require('cheerio');
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');

const PORT = process.env.PORT || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
fs.mkdirSync(DATA_DIR, { recursive: true });

const db = new Database(path.join(DATA_DIR, 'recipes.db'));
db.pragma('journal_mode = WAL');
db.exec(`
CREATE TABLE IF NOT EXISTS recipes (
  id INTEGER PRIMARY KEY AUTOINCREMENT, title TEXT, description TEXT, image TEXT, source_url TEXT,
  category TEXT, time_minutes INTEGER, servings TEXT, ingredients TEXT, steps TEXT,
  status TEXT DEFAULT 'approved', likes INTEGER DEFAULT 0, created_at INTEGER);
CREATE TABLE IF NOT EXISTS edits (
  id INTEGER PRIMARY KEY AUTOINCREMENT, recipe_id INTEGER, data TEXT, created_at INTEGER);
CREATE TABLE IF NOT EXISTS likes (
  recipe_id INTEGER, client_id TEXT, PRIMARY KEY (recipe_id, client_id));
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT, email TEXT UNIQUE, pass_hash TEXT, is_admin INTEGER DEFAULT 0, created_at INTEGER);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY, user_id INTEGER, expires INTEGER);
`);
db.exec("UPDATE recipes SET status='approved' WHERE status='pending'");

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
const wrap = fn => (req, res) => { try { fn(req, res); } catch (e) { res.status(400).json({ error: e.message }); } };

const app = express();
app.set('trust proxy', 1);
app.use(express.json({ limit: '100kb' }));


// ---------- Accounts ----------
const sha = s => crypto.createHash('sha256').update(String(s)).digest('hex');
const hashPw = pw => { const salt = crypto.randomBytes(16); return salt.toString('hex') + ':' + crypto.scryptSync(pw, salt, 64).toString('hex'); };
const checkPw = (pw, stored) => {
  const [s, h] = stored.split(':');
  return crypto.timingSafeEqual(crypto.scryptSync(pw, Buffer.from(s, 'hex'), 64), Buffer.from(h, 'hex'));
};
const DUMMY = hashPw('not-a-real-password');
const validEmail = e => /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(e);
function setUser(email, pw, isAdmin) {
  const u = db.prepare('SELECT id FROM users WHERE email=?').get(email);
  if (u) {
    db.prepare('UPDATE users SET pass_hash=? WHERE id=?').run(hashPw(pw), u.id);
    db.prepare('DELETE FROM sessions WHERE user_id=?').run(u.id);
  } else {
    db.prepare('INSERT INTO users (email,pass_hash,is_admin,created_at) VALUES (?,?,?,?)').run(email, hashPw(pw), isAdmin ? 1 : 0, Date.now());
  }
}

// First user (administrator). Set FIRST_USER_PASSWORD in your host's environment settings.
const FIRST_EMAIL = (process.env.FIRST_USER_EMAIL || 'pkurjanowicz5@gmail.com').trim().toLowerCase();
const FIRST_PW = process.env.FIRST_USER_PASSWORD;
if (FIRST_PW) {
  if (FIRST_PW.length < 10) { console.error('FIRST_USER_PASSWORD must be at least 10 characters.'); process.exit(1); }
  const ex = db.prepare('SELECT * FROM users WHERE email=?').get(FIRST_EMAIL);
  if (!ex) db.prepare('INSERT INTO users (email,pass_hash,is_admin,created_at) VALUES (?,?,1,?)').run(FIRST_EMAIL, hashPw(FIRST_PW), Date.now());
  else {
    db.prepare('UPDATE users SET is_admin=1 WHERE id=?').run(ex.id);
    if (!checkPw(FIRST_PW, ex.pass_hash)) setUser(FIRST_EMAIL, FIRST_PW, true); // changing the variable resets the password
  }
} else if (!db.prepare('SELECT 1 FROM users').get()) {
  console.error('Set the FIRST_USER_PASSWORD environment variable (10+ characters) to create the first user.'); process.exit(1);
}
db.prepare('DELETE FROM sessions WHERE expires<?').run(Date.now());

const cookies = req => Object.fromEntries((req.headers.cookie || '').split(';').map(c => c.trim().split('=')).filter(a => a[0]).map(([k, ...v]) => [k, v.join('=')]));
app.use((req, res, next) => {
  const t = cookies(req).sid;
  if (t) {
    const u = db.prepare('SELECT u.id,u.email,u.is_admin FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.token_hash=? AND s.expires>?').get(sha(t), Date.now());
    if (u) req.user = { id: u.id, email: u.email, isAdmin: !!u.is_admin };
  }
  next();
});

app.post('/api/login', limit(10, 15 * 60e3), wrap((req, res) => {
  const email = str(req.body.email, 200).toLowerCase(), pw = String(req.body.password || '');
  const u = db.prepare('SELECT * FROM users WHERE email=?').get(email);
  const ok = checkPw(pw, u ? u.pass_hash : DUMMY);
  if (!u || !ok) return res.status(401).json({ error: 'Wrong email or password.' });
  const t = crypto.randomBytes(32).toString('hex');
  db.prepare('INSERT INTO sessions VALUES (?,?,?)').run(sha(t), u.id, Date.now() + 30 * 864e5);
  res.setHeader('Set-Cookie', `sid=${t}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${30 * 86400}${req.secure ? '; Secure' : ''}`);
  res.json({ ok: true });
}));
app.post('/api/logout', (req, res) => {
  const t = cookies(req).sid;
  if (t) db.prepare('DELETE FROM sessions WHERE token_hash=?').run(sha(t));
  res.setHeader('Set-Cookie', 'sid=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0');
  res.json({ ok: true });
});

// Only the login page and its stylesheet are public. Everything else needs a login.
app.get('/login.html', (q, r) => r.sendFile(path.join(__dirname, 'public', 'login.html')));
app.get('/style.css', (q, r) => r.sendFile(path.join(__dirname, 'public', 'style.css')));
app.use((req, res, next) => {
  if (req.user) return next();
  if (req.path.startsWith('/api/')) return res.status(401).json({ error: 'Please log in.' });
  res.redirect('/login.html');
});
app.use(express.static(path.join(__dirname, 'public')));

const adminOnly = (req, res, next) => (req.user.isAdmin ? next() : res.status(403).json({ error: 'Administrators only.' }));
app.get('/api/me', (req, res) => res.json(req.user));
app.get('/api/users', adminOnly, wrap((req, res) => res.json(db.prepare('SELECT id,email,is_admin FROM users ORDER BY id').all())));
app.post('/api/users', adminOnly, wrap((req, res) => {
  const email = str(req.body.email, 200).toLowerCase(), pw = String(req.body.password || '');
  if (!validEmail(email)) throw new Error('Enter a valid email address.');
  if (pw.length < 10) throw new Error('Password must be at least 10 characters.');
  setUser(email, pw, false); // adds the user, or resets the password if the email already exists
  res.json({ ok: true });
}));
app.delete('/api/users/:id', adminOnly, wrap((req, res) => {
  if (+req.params.id === req.user.id) throw new Error('You cannot delete your own account.');
  db.prepare('DELETE FROM sessions WHERE user_id=?').run(req.params.id);
  db.prepare('DELETE FROM users WHERE id=?').run(req.params.id);
  res.json({ ok: true });
}));


// ---------- Public API ----------
app.get('/api/recipes', wrap((req, res) => {
  const w = ["status='approved'"], p = [];
  if (req.query.q) { w.push('(title LIKE ? OR ingredients LIKE ?)'); const q = `%${req.query.q}%`; p.push(q, q); }
  if (CATS.includes(req.query.category)) { w.push('category=?'); p.push(req.query.category); }
  const mt = parseInt(req.query.maxTime);
  if (mt > 0) { w.push('time_minutes>0 AND time_minutes<=?'); p.push(mt); }
  const order = req.query.sort === 'new' ? 'created_at DESC' : 'likes DESC, created_at DESC';
  res.json(db.prepare(`SELECT *, (SELECT COUNT(*) FROM likes l WHERE l.recipe_id=recipes.id AND l.client_id=?) AS liked FROM recipes WHERE ${w.join(' AND ')} ORDER BY ${order} LIMIT 200`).all('u' + req.user.id, ...p).map(out));
}));

app.post('/api/recipes', limit(10, 3600e3), wrap((req, res) => {
  const r = clean(req.body);
  db.prepare(`INSERT INTO recipes (title,description,image,source_url,category,time_minutes,servings,ingredients,steps,created_at)
    VALUES (?,?,?,?,?,?,?,?,?,?)`).run(r.title, r.description, r.image, r.source_url, r.category, r.time_minutes,
    r.servings, JSON.stringify(r.ingredients), JSON.stringify(r.steps), Date.now());
  res.json({ ok: true });
}));

app.post('/api/recipes/:id/edit', limit(20, 3600e3), wrap((req, res) => {
  const old = db.prepare('SELECT * FROM recipes WHERE id=?').get(req.params.id);
  if (!old) throw new Error('Recipe not found.');
  const r = clean(req.body);
  // The `edits` table doubles as history: the previous version is saved before each change.
  db.prepare('INSERT INTO edits (recipe_id,data,created_at) VALUES (?,?,?)').run(old.id, JSON.stringify(out(old)), Date.now());
  db.prepare('UPDATE recipes SET title=?,description=?,image=?,source_url=?,category=?,time_minutes=?,servings=?,ingredients=?,steps=? WHERE id=?')
    .run(r.title, r.description, r.image, r.source_url, r.category, r.time_minutes, r.servings, JSON.stringify(r.ingredients), JSON.stringify(r.steps), old.id);
  res.json({ ok: true });
}));

app.post('/api/recipes/:id/like', limit(120, 3600e3), wrap((req, res) => {
  const cid = 'u' + req.user.id;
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

app.listen(PORT, () => console.log(`Health Food Sponsors running on port ${PORT}`));
