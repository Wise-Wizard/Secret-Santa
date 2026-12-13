// Team Secret Santa — Node + Express + Postgres, made for Render.
const express = require('express');
const { Pool } = require('pg');
const crypto = require('crypto');
const path = require('path');

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: process.env.PGSSL ? { rejectUnauthorized: false } : false,
});
const ADMIN = process.env.ADMIN_PASSWORD || '';
const app = express();
app.use(express.json({ limit: '4mb' }));
app.disable('x-powered-by');

// ---------- helpers ----------
const rid = (n = 10) => crypto.randomBytes(16).toString('hex').slice(0, n);
const now = () => Date.now();
const today = () => {
  const d = new Date(new Date().toLocaleString('en-US', { timeZone: process.env.TZ || 'Asia/Kolkata' }));
  return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0') + '-' + String(d.getDate()).padStart(2, '0');
};
const str = (v, max) => String(v == null ? '' : v).trim().slice(0, max);
const hashPin = (pin) => {
  const salt = crypto.randomBytes(16).toString('hex');
  return salt + ':' + crypto.scryptSync(pin, salt, 32).toString('hex');
};
const checkPin = (pin, stored) => {
  if (!stored) return false;
  const [salt, h] = stored.split(':');
  const a = crypto.scryptSync(pin, salt, 32), b = Buffer.from(h, 'hex');
  return a.length === b.length && crypto.timingSafeEqual(a, b);
};
const safeEq = (a, b) => {
  const x = crypto.createHash('sha256').update(String(a)).digest(), y = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(x, y);
};
function shuffle(a) { for (let i = a.length - 1; i > 0; i--) { const j = crypto.randomInt(i + 1); [a[i], a[j]] = [a[j], a[i]]; } return a; }
function badSet(ex) { const b = new Set(); for (const x of ex || []) { const [p, q] = x.split('|'); b.add(p + '|' + q); b.add(q + '|' + p); } return b; }
// can every remaining giver still get a valid recipient? (bipartite matching)
function feasible(givers, recs, bad) {
  const match = {};
  const tryG = (g, seen) => {
    for (const r of recs) {
      if (r === g || bad.has(g + '|' + r) || seen.has(r)) continue;
      seen.add(r);
      if (match[r] == null || tryG(match[r], seen)) { match[r] = g; return true; }
    }
    return false;
  };
  return givers.every((g) => tryG(g, new Set()));
}
const wrap = (fn) => (req, res) => fn(req, res).catch((e) => { console.error(e); res.status(500).json({ error: 'Something went wrong. Please try again.' }); });
const fail = (res, code, msg) => res.status(code).json({ error: msg });

// ---------- database ----------
async function init() {
  await pool.query(`
  create table if not exists groups(id text primary key, name text not null, budget text default '', date text default '', note text default '', vis text default 'all', exclusions jsonb default '[]', round int default 0, created bigint);
  create table if not exists people(id text primary key, group_id text references groups(id) on delete cascade, name text not null, n int default 0, pin text, joined bigint, wishlist jsonb default '[]', interests text default '', upd bigint default 0);
  create table if not exists sessions(token text primary key, person_id text references people(id) on delete cascade, created bigint);
  create table if not exists assignments(group_id text references groups(id) on delete cascade, round int, giver text, recipient text, revealed boolean default false, at bigint, primary key(group_id, round, giver), unique(group_id, round, recipient));
  create table if not exists reservations(group_id text references groups(id) on delete cascade, owner text, item text, by_person text, primary key(owner, item));
  create table if not exists questions(id text primary key, group_id text references groups(id) on delete cascade, round int, from_person text, to_person text, text text, at bigint, read boolean default false, answer text default '', ans_at bigint);
  create table if not exists photos(id text primary key, type text, data bytea, created bigint);
  `);
  const { rows } = await pool.query('select count(*)::int c from groups');
  if (rows[0].c === 0) {
    await createGroup('team', 'Team Secret Santa 2026', { budget: '₹1,000', date: '2026-12-24', note: 'Tap your name, set a PIN, and draw your person.' },
      ['Hemant', 'Manav', 'Bhargava', 'Anisha', 'Krish', 'Hitesh', 'Dhruv', 'Swapna', 'Mithila', 'Nikhil', 'Shruthi', 'Allen', 'Keertitha']);
    await createGroup('test-environment', 'Test environment', { budget: '₹500', date: '2026-12-24', note: 'Practice run: tap a name, set a PIN, try the draw.' },
      ['Person 1', 'Person 2', 'Person 3', 'Person 4']);
    console.log('Seeded the team and test groups');
  }
}
async function createGroup(id, name, opts, names) {
  await pool.query('insert into groups(id,name,budget,date,note,created) values($1,$2,$3,$4,$5,$6)', [id, name, opts.budget || '', opts.date || '', opts.note || '', now()]);
  let n = 0;
  for (const nm of names) await pool.query('insert into people(id,group_id,name,n) values($1,$2,$3,$4)', [rid(), id, nm, ++n]);
}

// ---------- drawing (one transaction, group row locked, so no two people get the same name) ----------
async function drawFor(gid, pid) {
  const c = await pool.connect();
  try {
    await c.query('begin');
    const g = (await c.query('select * from groups where id=$1 for update', [gid])).rows[0];
    const have = await c.query('select recipient from assignments where group_id=$1 and round=$2 and giver=$3', [gid, g.round, pid]);
    if (have.rows.length) { await c.query('commit'); return { recipient: have.rows[0].recipient }; }
    const ids = (await c.query('select id from people where group_id=$1', [gid])).rows.map((r) => r.id);
    const as = (await c.query('select giver, recipient from assignments where group_id=$1 and round=$2', [gid, g.round])).rows;
    const done = new Set(as.map((a) => a.giver)), taken = new Set(as.map((a) => a.recipient)), bad = badSet(g.exclusions);
    const givers = ids.filter((x) => x !== pid && !done.has(x));
    for (const cand of shuffle(ids.filter((x) => x !== pid && !taken.has(x) && !bad.has(pid + '|' + x)))) {
      if (!feasible(givers, ids.filter((x) => !taken.has(x) && x !== cand), bad)) continue;
      await c.query('insert into assignments(group_id,round,giver,recipient,at) values($1,$2,$3,$4,$5)', [gid, g.round, pid, cand, now()]);
      await c.query('commit');
      return { recipient: cand, fresh: true };
    }
    await c.query('commit');
    return { recipient: null };
  } catch (e) { await c.query('rollback'); throw e; } finally { c.release(); }
}

// ---------- participant auth ----------
const fails = new Map();
async function member(req, res, next) {
  const t = req.get('x-token');
  if (!t) return fail(res, 401, 'Please pick your name first.');
  const { rows } = await pool.query('select p.* from sessions s join people p on p.id=s.person_id where s.token=$1 and p.group_id=$2', [t, req.params.gid]);
  if (!rows.length) return fail(res, 401, 'Your sign-in has expired. Pick your name again.');
  req.me = rows[0];
  next();
}
const m = (fn) => (req, res) => member(req, res, () => wrap(fn)(req, res)).catch((e) => { console.error(e); fail(res, 500, 'Something went wrong.'); });

async function loadGroup(gid) { return (await pool.query('select * from groups where id=$1', [gid])).rows[0]; }

// ---------- participant API ----------
app.get('/api/g/:gid', wrap(async (req, res) => {
  const g = await loadGroup(req.params.gid);
  if (!g) return fail(res, 404, 'This Secret Santa link isn’t set up. Check it with your organiser.');
  const people = (await pool.query('select id,name,n,pin is not null as joined,wishlist,interests,upd from people where group_id=$1 order by n, name', [g.id])).rows;
  const as = (await pool.query('select giver,recipient,revealed from assignments where group_id=$1 and round=$2', [g.id, g.round])).rows;
  const drawnSet = new Set(as.map((a) => a.giver));
  const out = {
    group: { id: g.id, name: g.name, budget: g.budget, date: g.date, note: g.note, vis: g.vis, pastDate: !!g.date && today() >= g.date },
    people: people.map((p) => ({ id: p.id, name: p.name, joined: p.joined, drawn: drawnSet.has(p.id), gifts: (p.wishlist || []).length })),
  };
  // who am I?
  const t = req.get('x-token');
  let me = null;
  if (t) me = (await pool.query('select p.* from sessions s join people p on p.id=s.person_id where s.token=$1 and p.group_id=$2', [t, g.id])).rows[0] || null;
  if (!me) return res.json(out);
  const mine = as.find((a) => a.giver === me.id);
  const resv = (await pool.query('select owner,item,by_person from reservations where group_id=$1', [g.id])).rows;
  const itemsFor = (p) => (p.wishlist || []).map((w) => {
    const r = resv.find((x) => x.owner === p.id && x.item === w.id);
    return { ...w, res: r ? (r.by_person === me.id ? 'me' : 'other') : null };
  });
  out.me = { id: me.id, name: me.name, wishlist: me.wishlist || [], interests: me.interests || '', drawn: !!mine };
  if (mine) {
    const r = people.find((p) => p.id === mine.recipient);
    out.match = r ? { id: r.id, name: r.name, wishlist: itemsFor(r), interests: r.interests || '', upd: Number(r.upd) || 0 } : { id: null, name: 'someone who has left the group', wishlist: [], interests: '' };
    out.revealedMe = mine.revealed;
  }
  out.others = g.vis === 'all' ? people.filter((p) => p.id !== me.id).map((p) => ({ id: p.id, wishlist: itemsFor(p), interests: p.interests || '' })) : [];
  const qs = (await pool.query('select id,from_person,to_person,text,read,answer,at from questions where group_id=$1 and round=$2 and (from_person=$3 or to_person=$3) order by at', [g.id, g.round, me.id])).rows;
  out.asked = qs.filter((q) => q.from_person === me.id).map((q) => ({ id: q.id, text: q.text, read: q.read, answer: q.answer }));
  out.inbox = qs.filter((q) => q.to_person === me.id).map((q) => ({ id: q.id, text: q.text, read: q.read, answer: q.answer })); // no asker: anonymous
  out.reveals = as.filter((a) => a.revealed).map((a) => ({ giver: a.giver, recipient: a.recipient }));
  res.json(out);
}));

// tap your name: first time sets a PIN, later checks it; then draws straight away
app.post('/api/g/:gid/claim', wrap(async (req, res) => {
  const pid = str(req.body.pid, 40), pin = str(req.body.pin, 12);
  if (!/^\d{4}$/.test(pin)) return fail(res, 400, 'Your PIN must be 4 digits.');
  const p = (await pool.query('select * from people where id=$1 and group_id=$2', [pid, req.params.gid])).rows[0];
  if (!p) return fail(res, 404, 'That name isn’t in this group any more.');
  const f = fails.get(pid);
  if (f && f.until > now()) return fail(res, 429, 'Too many wrong PINs. Wait a minute and try again.');
  if (p.pin) {
    if (!checkPin(pin, p.pin)) {
      const c = (f && f.until <= now() ? 0 : (f ? f.count : 0)) + 1;
      fails.set(pid, { count: c, until: c >= 5 ? now() + 60000 : 0 });
      return fail(res, 403, 'That PIN doesn’t match. If you’ve forgotten it, ask the organiser to reset it.');
    }
  } else {
    const r = await pool.query('update people set pin=$1, joined=$2 where id=$3 and pin is null', [hashPin(pin), now(), pid]);
    if (!r.rowCount) return fail(res, 409, 'Someone just joined with that name. If it’s you, enter your PIN.');
  }
  fails.delete(pid);
  const token = rid(40);
  await pool.query('insert into sessions(token,person_id,created) values($1,$2,$3)', [token, pid, now()]);
  const d = await drawFor(req.params.gid, pid);
  res.json({ token, first: !p.pin, recipient: d.recipient, fresh: !!d.fresh });
}));

app.post('/api/g/:gid/draw', m(async (req, res) => {
  const d = await drawFor(req.params.gid, req.me.id);
  if (!d.recipient) return fail(res, 409, 'There’s no valid name left for you. This can happen when people are added after most have drawn, or when exclusions are tight. Ask the organiser to reset the draw.');
  res.json(d);
}));

const touch = (id) => pool.query('update people set upd=$1 where id=$2', [now(), id]);
app.post('/api/g/:gid/wish', m(async (req, res) => {
  const text = str(req.body.text, 140), img = /^\/photo\/[a-f0-9]{10,40}$/.test(req.body.img || '') ? req.body.img : '';
  let link = str(req.body.link, 500);
  if (link && !/^https?:\/\//i.test(link)) link = 'https://' + link;
  if (link && !/^https?:\/\/[^\s<>"']+$/i.test(link)) link = '';
  if (!text && !link && !img) return fail(res, 400, 'Add a description, link or photo.');
  const list = [...(req.me.wishlist || []), { id: rid(8), text: text || (link ? 'Gift from link' : 'Gift in photo'), link, img }].slice(0, 40);
  await pool.query('update people set wishlist=$1, upd=$2 where id=$3', [JSON.stringify(list), now(), req.me.id]);
  res.json({ ok: true });
}));
app.post('/api/g/:gid/wish/delete', m(async (req, res) => {
  const list = (req.me.wishlist || []).filter((w) => w.id !== req.body.id);
  await pool.query('update people set wishlist=$1, upd=$2 where id=$3', [JSON.stringify(list), now(), req.me.id]);
  await pool.query('delete from reservations where owner=$1 and item=$2', [req.me.id, str(req.body.id, 20)]);
  res.json({ ok: true });
}));
app.post('/api/g/:gid/interests', m(async (req, res) => {
  await pool.query('update people set interests=$1, upd=$2 where id=$3', [str(req.body.interests, 400), now(), req.me.id]);
  res.json({ ok: true });
}));
app.post('/api/g/:gid/reserve', m(async (req, res) => {
  const owner = str(req.body.owner, 40), item = str(req.body.item, 20);
  if (owner === req.me.id) return fail(res, 400, 'You can’t reserve your own gift.');
  if (req.body.on) {
    const o = (await pool.query('select wishlist from people where id=$1 and group_id=$2', [owner, req.params.gid])).rows[0];
    if (!o || !(o.wishlist || []).some((w) => w.id === item)) return fail(res, 404, 'That gift is no longer on the list.');
    const r = await pool.query('insert into reservations(group_id,owner,item,by_person) values($1,$2,$3,$4) on conflict do nothing', [req.params.gid, owner, item, req.me.id]);
    if (!r.rowCount) return fail(res, 409, 'Someone has already reserved that gift.');
  } else {
    await pool.query('delete from reservations where owner=$1 and item=$2 and by_person=$3', [owner, item, req.me.id]);
  }
  res.json({ ok: true });
}));
app.post('/api/g/:gid/ask', m(async (req, res) => {
  const g = await loadGroup(req.params.gid), text = str(req.body.text, 200);
  if (!text) return fail(res, 400, 'Write a question first.');
  const a = (await pool.query('select recipient from assignments where group_id=$1 and round=$2 and giver=$3', [g.id, g.round, req.me.id])).rows[0];
  if (!a) return fail(res, 400, 'Draw your name first.');
  const unread = (await pool.query('select 1 from questions where group_id=$1 and round=$2 and from_person=$3 and read=false', [g.id, g.round, req.me.id])).rows.length;
  if (unread) return fail(res, 409, 'Wait until they’ve read your last question.');
  await pool.query('insert into questions(id,group_id,round,from_person,to_person,text,at) values($1,$2,$3,$4,$5,$6,$7)', [rid(), g.id, g.round, req.me.id, a.recipient, text, now()]);
  res.json({ ok: true });
}));
app.post('/api/g/:gid/answer', m(async (req, res) => {
  const ans = str(req.body.answer, 300);
  const r = await pool.query('update questions set read=true' + (ans ? ', answer=$3, ans_at=$4' : '') + ' where id=$1 and to_person=$2', ans ? [str(req.body.id, 20), req.me.id, ans, now()] : [str(req.body.id, 20), req.me.id]);
  if (!r.rowCount) return fail(res, 404, 'That question is gone.');
  res.json({ ok: true });
}));
app.post('/api/g/:gid/reveal', m(async (req, res) => {
  const g = await loadGroup(req.params.gid);
  if (!(g.date && today() >= g.date)) return fail(res, 400, 'You can reveal yourself from the exchange date.');
  await pool.query('update assignments set revealed=true where group_id=$1 and round=$2 and giver=$3', [g.id, g.round, req.me.id]);
  res.json({ ok: true });
}));
app.post('/api/g/:gid/photo', m(async (req, res) => {
  const type = str(req.body.type, 20), data = String(req.body.data || '');
  if (!/^image\/(jpeg|png|webp)$/.test(type)) return fail(res, 400, 'Use a JPEG, PNG or WebP photo.');
  const buf = Buffer.from(data, 'base64');
  if (!buf.length || buf.length > 1.5 * 1024 * 1024) return fail(res, 400, 'That photo is too large.');
  const id = rid(24);
  await pool.query('insert into photos(id,type,data,created) values($1,$2,$3,$4)', [id, type, buf, now()]);
  res.json({ img: '/photo/' + id });
}));
app.get('/photo/:id', wrap(async (req, res) => {
  const p = (await pool.query('select type,data from photos where id=$1', [req.params.id])).rows[0];
  if (!p) return res.status(404).end();
  res.set('Content-Type', p.type).set('Cache-Control', 'public, max-age=31536000, immutable').set('X-Content-Type-Options', 'nosniff').send(p.data);
}));

// ---------- organiser API (password from the ADMIN_PASSWORD setting) ----------
const admin = (fn) => wrap(async (req, res) => {
  if (!ADMIN) return fail(res, 503, 'The organiser password hasn’t been set on the server.');
  if (!safeEq(req.get('x-admin') || '', ADMIN)) return fail(res, 401, 'Wrong organiser password.');
  return fn(req, res);
});
app.get('/api/admin/groups', admin(async (req, res) => {
  const { rows } = await pool.query(`select g.id, g.name, (select count(*)::int from people p where p.group_id=g.id) people,
    (select count(*)::int from people p where p.group_id=g.id and p.pin is not null) joined from groups g order by g.created`);
  res.json(rows);
}));
app.post('/api/admin/groups', admin(async (req, res) => {
  const name = str(req.body.name, 60);
  if (!name) return fail(res, 400, 'Give the group a name.');
  let id = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30) || 'group';
  if ((await loadGroup(id)) || ['admin', 'api', 'photo'].includes(id)) id += '-' + rid(4);
  await createGroup(id, name, {}, []);
  res.json({ id });
}));
app.get('/api/admin/g/:gid', admin(async (req, res) => {
  const g = await loadGroup(req.params.gid);
  if (!g) return fail(res, 404, 'No such group.');
  const people = (await pool.query('select id,name,n,pin is not null as joined,jsonb_array_length(wishlist) gifts,interests from people where group_id=$1 order by n, name', [g.id])).rows;
  const as = (await pool.query('select giver,recipient from assignments where group_id=$1 and round=$2', [g.id, g.round])).rows;
  const past = !!g.date && today() >= g.date;
  res.json({
    group: { id: g.id, name: g.name, budget: g.budget, date: g.date, note: g.note, vis: g.vis, exclusions: g.exclusions, pastDate: past },
    people: people.map((p) => ({ id: p.id, name: p.name, joined: p.joined, gifts: p.gifts, interests: !!p.interests, drawn: as.some((a) => a.giver === p.id) })),
    pairs: past ? as : null, // the full list only after the exchange date
  });
}));
app.put('/api/admin/g/:gid', admin(async (req, res) => {
  const g = await loadGroup(req.params.gid);
  if (!g) return fail(res, 404, 'No such group.');
  const b = req.body, ids = new Set((await pool.query('select id from people where group_id=$1', [g.id])).rows.map((r) => r.id));
  const ex = Array.isArray(b.exclusions) ? b.exclusions.filter((x) => typeof x === 'string' && x.split('|').length === 2 && x.split('|').every((i) => ids.has(i))).slice(0, 100) : g.exclusions;
  const date = /^\d{4}-\d{2}-\d{2}$/.test(b.date || '') ? b.date : (b.date === '' ? '' : g.date);
  await pool.query('update groups set name=$2,budget=$3,date=$4,note=$5,vis=$6,exclusions=$7 where id=$1', [g.id, str(b.name ?? g.name, 60) || g.name, str(b.budget ?? g.budget, 30), date, str(b.note ?? g.note, 200), b.vis === 'match' || b.vis === 'all' ? b.vis : g.vis, JSON.stringify(ex)]);
  res.json({ ok: true });
}));
app.post('/api/admin/g/:gid/people', admin(async (req, res) => {
  const name = str(req.body.name, 40);
  if (!name) return fail(res, 400, 'Type a name.');
  const dup = (await pool.query('select 1 from people where group_id=$1 and lower(name)=lower($2)', [req.params.gid, name])).rows.length;
  if (dup) return fail(res, 409, 'That name is already in the group.');
  const n = (await pool.query('select coalesce(max(n),0)+1 n from people where group_id=$1', [req.params.gid])).rows[0].n;
  await pool.query('insert into people(id,group_id,name,n) values($1,$2,$3,$4)', [rid(), req.params.gid, name, n]);
  res.json({ ok: true });
}));
app.post('/api/admin/g/:gid/people/:pid/remove', admin(async (req, res) => {
  await pool.query('delete from people where id=$1 and group_id=$2', [req.params.pid, req.params.gid]);
  await pool.query('delete from reservations where owner=$1 or by_person=$1', [req.params.pid]);
  res.json({ ok: true });
}));
app.post('/api/admin/g/:gid/people/:pid/resetpin', admin(async (req, res) => {
  await pool.query('update people set pin=null where id=$1 and group_id=$2', [req.params.pid, req.params.gid]);
  await pool.query('delete from sessions where person_id=$1', [req.params.pid]);
  res.json({ ok: true });
}));
app.post('/api/admin/g/:gid/reset', admin(async (req, res) => {
  await pool.query('update groups set round=round+1 where id=$1', [req.params.gid]);
  await pool.query('delete from reservations where group_id=$1', [req.params.gid]);
  await pool.query('delete from questions where group_id=$1', [req.params.gid]);
  res.json({ ok: true });
}));
app.post('/api/admin/g/:gid/delete', admin(async (req, res) => {
  await pool.query('delete from groups where id=$1', [req.params.gid]);
  res.json({ ok: true });
}));

// ---------- pages ----------
const pub = path.join(__dirname, 'public');
app.get('/', (req, res) => res.redirect('/g/team'));
app.get('/g/:gid', (req, res) => res.sendFile(path.join(pub, 'app.html')));
app.get('/admin', (req, res) => res.sendFile(path.join(pub, 'admin.html')));
app.get('/healthz', (req, res) => res.send('ok'));

const port = process.env.PORT || 3000;
init().then(() => app.listen(port, () => console.log('Secret Santa running on port ' + port)))
  .catch((e) => { console.error('Could not start:', e); process.exit(1); });
