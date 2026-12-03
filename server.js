// Book club voting server. Zero dependencies: Node's http module + a JSON file.
// Run: node server.js   (PORT and DATA_DIR env vars are optional)

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT) || 3000;
const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, 'data');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const PUBLIC_DIR = path.join(__dirname, 'public');

// Each vote carries its own rules (set when it's created); these are the defaults.
const DEFAULT_RULES = { total: 10, maxPerBook: 5, minBooks: 3 };
// Only Open Library cover images, so a book can't point the page at an arbitrary URL.
const COVER_URL = /^https:\/\/covers\.openlibrary\.org\/b\/id\/\d+-[SML]\.jpg$/;
const DEFAULT_MEMBERS = ['JC', 'Lee', 'Jack', 'Furf', 'Cameron', 'Stacks', 'Bucci', 'Dacher'];

/* ---------- Storage ---------- */
// Node runs handlers one at a time, so read-modify-write on an in-memory copy is safe.
// Writes go to a temp file and are renamed into place so a crash can't leave half a file.
let db;
function load() {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  if (fs.existsSync(DB_FILE)) db = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
  else { db = { members: [...DEFAULT_MEMBERS], polls: [] }; save(); }
}
function save() {
  const tmp = DB_FILE + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DB_FILE);
}
const id = () => crypto.randomBytes(6).toString('base64url');

/* ---------- Domain ---------- */
const isClosed = p => Date.now() >= new Date(p.deadline).getTime();
const sum = o => Object.values(o).reduce((a, b) => a + b, 0);
const findMember = name => db.members.find(m => m.toLowerCase() === String(name || '').trim().toLowerCase());
const eligibleCount = (p, who) => p.options.filter(o => o.submittedBy !== who).length;
const rulesOf = p => ({ ...DEFAULT_RULES, ...p.rules });
const requiredVotes = (p, who) => Math.min(rulesOf(p).total, eligibleCount(p, who) * rulesOf(p).maxPerBook);
// With fewer eligible books than the minimum, you just vote for all of them.
const minBooks = (p, who) => Math.min(rulesOf(p).minBooks, eligibleCount(p, who));

// Validate the rules a vote is created (or edited) with. Missing values fall back to the defaults.
function cleanRules(raw = {}, current = DEFAULT_RULES) {
  const int = (v, fallback, lo, hi, name) => {
    const n = v === undefined || v === '' ? fallback : Number(v);
    if (!Number.isInteger(n) || n < lo || n > hi) throw httpError(400, `${name} must be a whole number from ${lo} to ${hi}`);
    return n;
  };
  const total = int(raw.total, current.total, 1, 100, 'Votes per person');
  const maxPerBook = int(raw.maxPerBook, current.maxPerBook, 1, total, 'Max votes per book');
  const minBooks = int(raw.minBooks, current.minBooks, 1, total, 'Minimum books');
  return { total, maxPerBook, minBooks };
}
const sameRules = (a, b) => a.total === b.total && a.maxPerBook === b.maxPerBook && a.minBooks === b.minBooks;

function tally(p) {
  const rows = p.options.map(o => {
    let points = 0, voters = 0;
    for (const b of Object.values(p.ballots)) if (b[o.id]) { points += b[o.id]; voters++; }
    return { optionId: o.id, points, voters };
  }).sort((a, b) => b.points - a.points || b.voters - a.voters);
  const top = rows[0]?.points || 0;
  rows.forEach(r => { r.winner = top > 0 && r.points === top; });
  return rows;
}

// What a given member is allowed to see. Results (and everyone's ballots) stay hidden
// until you've voted or the deadline has passed.
function view(p, me, { full }) {
  const closed = isClosed(p);
  const voted = !!(me && p.ballots[me]);
  const canSeeResults = closed || voted;
  const out = {
    id: p.id, title: p.title, deadline: p.deadline, createdBy: p.createdBy, createdAt: p.createdAt,
    closed, voted, optionCount: p.options.length,
    voters: Object.keys(p.ballots),           // who has voted (not how) is always visible
    rules: { ...rulesOf(p), required: me ? requiredVotes(p, me) : rulesOf(p).total, minBooks: me ? minBooks(p, me) : rulesOf(p).minBooks },
    settings: rulesOf(p),                     // the vote's configured rules, unadjusted
  };
  if (canSeeResults) out.results = tally(p);
  if (full) {
    out.options = p.options;
    out.myBallot = voted ? p.ballots[me] : null;
    if (closed) out.ballots = p.ballots;      // full breakdown only once locked
  } else if (closed) {
    out.options = p.options.map(o => ({ id: o.id, book: o.book, cover: o.cover }));
  }
  return out;
}

function cleanOptions(raw, existing = []) {
  if (!Array.isArray(raw)) throw httpError(400, 'options must be a list');
  const opts = raw
    .map(o => ({
      id: existing.some(e => e.id === o.id) ? o.id : id(),
      book: String(o.book || '').trim().slice(0, 200),
      summary: String(o.summary || '').trim().slice(0, 2000),
      why: String(o.why || '').trim().slice(0, 2000),
      cover: COVER_URL.test(String(o.cover || '')) ? o.cover : '',
      submittedBy: findMember(o.submittedBy),
    }))
    .filter(o => o.book);
  if (opts.length < 2) throw httpError(400, 'Add at least two books');
  if (opts.some(o => !o.submittedBy)) throw httpError(400, 'Every book needs a member as submitter');
  if (new Set(opts.map(o => o.submittedBy)).size < opts.length) throw httpError(400, 'One book per person');
  return opts;
}

function parseDeadline(v) {
  const d = new Date(v);
  if (isNaN(d)) throw httpError(400, 'Invalid deadline');
  return d.toISOString();
}

/* ---------- HTTP plumbing ---------- */
function httpError(status, message) { const e = new Error(message); e.status = status; return e; }
function send(res, status, body) {
  res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(body));
}
async function readJson(req) {
  let data = '';
  for await (const chunk of req) { data += chunk; if (data.length > 1e6) throw httpError(413, 'Too large'); }
  try { return data ? JSON.parse(data) : {}; } catch { throw httpError(400, 'Bad JSON'); }
}
// No passwords: the client says who it is. Fine for a trusted group of friends.
function whoami(req) {
  const name = decodeURIComponent(req.headers['x-member'] || '');
  return findMember(name) || null;
}
function requireMember(req) {
  const me = whoami(req);
  if (!me) throw httpError(401, 'Pick who you are first');
  return me;
}
function getPoll(pid) {
  const p = db.polls.find(x => x.id === pid);
  if (!p) throw httpError(404, 'Vote not found');
  return p;
}

const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.ico': 'image/x-icon' };
function serveStatic(req, res, pathname) {
  let file = path.normalize(path.join(PUBLIC_DIR, pathname));
  if (!file.startsWith(PUBLIC_DIR)) { res.writeHead(403); return res.end(); }
  if (!fs.existsSync(file) || fs.statSync(file).isDirectory()) file = path.join(PUBLIC_DIR, 'index.html');
  res.writeHead(200, { 'Content-Type': MIME[path.extname(file)] || 'application/octet-stream' });
  fs.createReadStream(file).pipe(res);
}

/* ---------- Routes ---------- */
async function api(req, res, pathname) {
  const parts = pathname.split('/').filter(Boolean).slice(1); // drop "api"
  const m = req.method;

  // Members
  if (parts[0] === 'members' && parts.length === 1) {
    if (m === 'GET') return send(res, 200, { members: db.members });
    if (m === 'POST') {
      const { name } = await readJson(req);
      const clean = String(name || '').trim().slice(0, 40);
      if (!clean) throw httpError(400, 'Name required');
      const existing = findMember(clean);
      if (!existing) { db.members.push(clean); save(); }
      return send(res, 200, { name: existing || clean, members: db.members });
    }
  }

  // Polls
  if (parts[0] === 'polls') {
    const me = whoami(req);
    if (parts.length === 1 && m === 'GET') {
      const polls = [...db.polls].sort((a, b) => new Date(b.deadline) - new Date(a.deadline));
      return send(res, 200, { polls: polls.map(p => view(p, me, { full: false })) });
    }
    if (parts.length === 1 && m === 'POST') {
      const who = requireMember(req);
      // One vote at a time: finish (or close) the current one before starting another.
      if (db.polls.some(x => !isClosed(x))) throw httpError(409, "There's already a vote running. Close it before starting a new one.");
      const body = await readJson(req);
      const title = String(body.title || '').trim().slice(0, 120);
      if (!title) throw httpError(400, 'Title required');
      const deadline = parseDeadline(body.deadline);
      if (new Date(deadline) <= new Date()) throw httpError(400, 'Deadline must be in the future');
      const p = { id: id(), title, deadline, createdBy: who, createdAt: new Date().toISOString(), options: cleanOptions(body.options), rules: cleanRules(body.rules), ballots: {} };
      db.polls.push(p); save();
      return send(res, 201, view(p, who, { full: true }));
    }

    const p = getPoll(parts[1]);
    if (parts.length === 2 && m === 'GET') return send(res, 200, view(p, me, { full: true }));

    if (parts.length === 2 && m === 'PUT') {
      const who = requireMember(req);
      if (isClosed(p)) throw httpError(409, 'Voting is closed — this vote is locked');
      const body = await readJson(req);
      const title = String(body.title || '').trim().slice(0, 120);
      if (!title) throw httpError(400, 'Title required');
      const deadline = parseDeadline(body.deadline);
      const options = cleanOptions(body.options, p.options);
      // Once people have voted, details and the deadline can change but the set of books (and who pitched them) can't.
      if (Object.keys(p.ballots).length && (options.length !== p.options.length
          || p.options.some(o => !options.find(x => x.id === o.id && x.submittedBy === o.submittedBy))))
        throw httpError(409, "People have voted, so books can't be added, removed or reassigned. Reset votes first.");
      const rules = cleanRules(body.rules, rulesOf(p));
      if (Object.keys(p.ballots).length && !sameRules(rules, rulesOf(p)))
        throw httpError(409, "People have voted, so the voting rules can't change. Reset votes first.");
      // Drop votes for removed books, or votes someone now has on their own book.
      for (const [voter, b] of Object.entries(p.ballots)) {
        for (const oid of Object.keys(b)) {
          const o = options.find(x => x.id === oid);
          if (!o || o.submittedBy === voter) delete b[oid];
        }
        if (!sum(b)) delete p.ballots[voter];
      }
      Object.assign(p, { title, deadline, options, rules });
      save();
      return send(res, 200, view(p, who, { full: true }));
    }

    if (parts.length === 2 && m === 'DELETE') {
      requireMember(req);
      db.polls = db.polls.filter(x => x.id !== p.id); save();
      return send(res, 200, { ok: true });
    }

    if (parts[2] === 'reset' && m === 'POST') {
      const who = requireMember(req);
      if (isClosed(p)) throw httpError(409, 'Voting is closed — reopen it before resetting votes');
      p.ballots = {}; save();
      return send(res, 200, view(p, who, { full: true }));
    }

    if (parts[2] === 'reopen' && m === 'POST') {
      const who = requireMember(req);
      if (!isClosed(p)) throw httpError(409, 'Voting is already open');
      if (db.polls.some(x => x !== p && !isClosed(x))) throw httpError(409, "There's already a vote running. Close it before reopening this one.");
      // Only the latest vote, so the book numbering on the shelf stays in order.
      if (db.polls.some(x => x !== p && new Date(x.deadline) > new Date(p.deadline))) throw httpError(409, 'Only the most recent vote can be reopened');
      p.deadline = new Date(Date.now() + 86400000).toISOString(); save();
      return send(res, 200, view(p, who, { full: true }));
    }

    if (parts[2] === 'close' && m === 'POST') {
      const who = requireMember(req);
      if (!isClosed(p)) { p.deadline = new Date().toISOString(); save(); }
      return send(res, 200, view(p, who, { full: true }));
    }

    if (parts[2] === 'ballot' && m === 'POST') {
      const who = requireMember(req);
      if (isClosed(p)) throw httpError(409, 'Voting closed before your ballot arrived');
      if (p.ballots[who]) throw httpError(409, 'You already voted');
      const { votes } = await readJson(req);
      if (!votes || typeof votes !== 'object') throw httpError(400, 'votes required');
      const ballot = {};
      for (const [oid, nRaw] of Object.entries(votes)) {
        const n = Number(nRaw);
        if (!n) continue;
        const o = p.options.find(x => x.id === oid);
        if (!o) throw httpError(400, 'Unknown book');
        if (!Number.isInteger(n) || n < 0 || n > rulesOf(p).maxPerBook) throw httpError(400, `0–${rulesOf(p).maxPerBook} votes per book`);
        if (o.submittedBy === who) throw httpError(400, "You can't vote for your own book");
        ballot[oid] = n;
      }
      const need = requiredVotes(p, who);
      if (sum(ballot) !== need) throw httpError(400, `Place exactly ${need} votes`);
      if (Object.keys(ballot).length < minBooks(p, who)) throw httpError(400, `Spread your votes over at least ${minBooks(p, who)} books`);
      p.ballots[who] = ballot; save();
      return send(res, 200, view(p, who, { full: true }));
    }
  }

  throw httpError(404, 'Not found');
}

load();
http.createServer(async (req, res) => {
  const { pathname } = new URL(req.url, 'http://x');
  try {
    if (pathname.startsWith('/api/')) return await api(req, res, pathname);
    if (req.method !== 'GET') throw httpError(405, 'Method not allowed');
    serveStatic(req, res, pathname);
  } catch (e) {
    if (!e.status) console.error(e);
    send(res, e.status || 500, { error: e.status ? e.message : 'Server error' });
  }
}).listen(PORT, () => console.log(`Book club vote running at http://localhost:${PORT}`));
