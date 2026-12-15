// Prospector for Gmail: content script on https://mail.google.com/*, loaded after shared.js (parseTemplates,
// fillVars, placeholdersIn, PLACEHOLDER_SRC, firstName, dncHit, normDnc, emailDomain, freshDraft, getSettings,
// DEFAULTS, FREE_MAIL).
//
// Every compose/reply editor gets one bar just above its body: a Templates menu (inserts at the caret with
// execCommand, so Cmd+Z undoes it) and warnings for do-not-contact recipients and unfilled placeholders.
// Every opened message from an outside person gets a removal-request bar when its new text asks to be removed,
// and a subtle "add <name> to draft" action.
//
// Rules kept here: never sends, saves or edits a message by itself (the only body change is the template the user
// clicks); no network requests; page and email data reach the DOM only as text (the insert HTML is escaped);
// recipients are read only inside the editor's own compose container, and when the recipient is unclear the
// placeholder stays. The MutationObserver runs at most 2 passes a second, ignores our own nodes, and a pass only
// touches the DOM when something changed.
(() => {
  'use strict';
  if (window.__prospectorGmail) return;
  window.__prospectorGmail = true;

  /* ---------------- Gmail DOM conventions (mirrored by test/fixtures/gmail-mock.html) ---------------- */
  const EDITOR = 'div[contenteditable="true"][g_editable="true"]';
  const SUBJECT = 'input[name="subjectbox"]';
  const CHIP = '[data-hovercard-id], [email]';                     // recipient chips and name spans
  const FIELD = '[name="to"], [name="cc"], [name="bcc"]';
  const COMPOSE_HINT = SUBJECT + ', ' + FIELD + ', ' + CHIP;      // what a compose container holds
  const ELSEWHERE = '.adn, .gD, tr.zA, ' + EDITOR;                 // thread messages, inbox rows, other editors
  const BODY = 'div.a3s';                                          // an opened message's body, inside .adn
  const SENDER = '.gD[email]';
  const QUOTED = '[class*="gmail_quote"], blockquote, [class*="gmail_extra"]';
  const NOT_NEW = QUOTED + ', [class*="gmail_signature"], [id*="divRplyFwdMsg"], [id*="appendonsend"], .h5, .adL, .yj6qo';
  const BLOCK = /^(?:DIV|P|LI|UL|OL|TR|TABLE|H[1-6]|BLOCKQUOTE|PRE|HR|SECTION|ARTICLE|HEADER|FOOTER|CENTER)$/;
  const INVISIBLE = /^(?:STYLE|SCRIPT|TEMPLATE|NOSCRIPT)$/;

  const REMOVAL = /\b(?:remove\s+me|unsubscribe\s+me|take\s+me\s+off|opt\s+me\s+out|not\s+interested|stop\s+(?:e-?mailing|contacting|sending|messaging)|(?:do\s+not|don['’]?t)\s+(?:contact|e-?mail))\b/i;
  const AUTOMATED = /no[-_.]?reply|do[-_.]?not[-_.]?reply|notification|mailer[-_.]?daemon|postmaster|bounce|^(?:notify|alerts?|newsletters?|news|digest|updates|automated)(?:[-_.+]|$)/i;
  const EMAILS = /[a-z0-9._%+'-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,}/gi;
  const isEmail = s => /^[^\s@<>()",;]+@[^\s@<>()",;]+\.[a-z]{2,}$/i.test(s);
  const PERSON_KEYS = ['person', 'designation', 'email', 'phone', 'linkedin'];
  const GAP = 500; // ms between observer passes

  /* ---------------- State ---------------- */
  let settings = withDefaults({}), people = Object.create(null), own = '', dead = false, passes = 0, timer = 0, lastRun = 0;
  const eds = new Map();      // editor -> {ed, bar, btn, warn, box, key, placed[], off}
  const msgs = new WeakMap(); // message body -> {info, wrap, key, placed[], off, added, drafted, dncErr, draftErr}
  let menu = null;            // the open Templates menu: {el, st}

  function withDefaults(s) {
    const o = { ...DEFAULTS };
    for (const k of Object.keys(s || {})) if (s[k] !== undefined) o[k] = s[k];
    o.dnc = (Array.isArray(o.dnc) ? o.dnc : []).map(normDnc).filter(Boolean);
    return o;
  }
  function setPeople(p) {
    people = Object.create(null);
    if (p && typeof p === 'object') for (const [k, v] of Object.entries(p)) people[String(k).trim().toLowerCase()] = v;
  }
  const entry = k => { const v = people[k]; return Array.isArray(v) ? v : v && typeof v === 'object' ? [v.first, v.company] : []; };
  const companyOf = e => String(entry(e)[1] || entry('@' + emailDomain(e))[1] || '').trim();
  const alive = () => { try { return !!(chrome.runtime && chrome.runtime.id); } catch (_) { return false; } };

  // Small DOM builder: attributes via setAttribute, children appended as nodes or text (never parsed as HTML).
  function el(tag, attrs, ...kids) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) if (v != null && v !== false) n.setAttribute(k, v === true ? '' : v);
    for (const k of kids) if (k != null && k !== false && k !== '') n.append(k);
    return n;
  }
  // Gmail's dark themes render light text; style our nodes to match.
  function isDark(n) {
    const c = (getComputedStyle(n).color.match(/[\d.]+/g) || []).map(Number);
    return c.length >= 3 && 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2] > 150;
  }

  /* ---------------- Who is who ---------------- */
  // The signed-in account: the last address in the title ("Inbox (3) - you@example.com - Example Mail").
  function refreshOwn() {
    const m = document.title.match(EMAILS);
    if (m) { own = m[m.length - 1].toLowerCase(); return; }
    if (own) return;
    const a = document.querySelector('a[aria-label*="@"][href*="accounts.google.com"]');
    const n = a && (a.getAttribute('aria-label') || '').match(EMAILS);
    if (n) own = n[n.length - 1].toLowerCase();
  }
  // Own domain (or only the own address when the account is on free mail).
  function isOwn(email) {
    if (!own) return false;
    const dom = own.split('@')[1], d = email.split('@')[1] || '';
    return FREE_MAIL.test(dom) ? email === own : d === dom || d.endsWith('.' + dom);
  }

  // The editor's compose container: the nearest ancestor that also holds its subject box or recipient fields.
  // Stops (null = recipients unknown) at thread messages, inbox rows, another editor, main or navigation.
  function composeOf(ed) {
    let n = ed.parentElement;
    for (let depth = 0; n && n !== document.body && depth < 16; n = n.parentElement, depth++) {
      if (n.matches('[role="main"], [role="navigation"], .adn')) return null;
      for (const x of n.querySelectorAll(COMPOSE_HINT + ', ' + ELSEWHERE)) {
        if (x === ed || ed.contains(x) || x.closest('[data-pgx]')) continue;
        return x.matches(ELSEWHERE) ? null : n;
      }
    }
    return null;
  }
  // External recipients of one compose: [{email, name, field: 'to'|'cc'|'bcc'|''}].
  function recipients(st) {
    const box = st.box, found = new Map();
    if (!box) return [];
    const add = (email, name, field) => {
      email = String(email || '').trim().toLowerCase();
      if (!isEmail(email)) return;
      name = String(name || '').replace(/\s+/g, ' ').trim().slice(0, 100);
      const r = found.get(email);
      if (!r) found.set(email, { email, name, field });
      else { r.name = r.name || name; r.field = r.field || field; }
    };
    const fieldOf = x => { const f = x.closest(FIELD); return f && box.contains(f) ? f.getAttribute('name') : ''; };
    for (const x of box.querySelectorAll(CHIP)) {
      if (st.ed.contains(x) || x.closest('[data-pgx]')) continue;
      add(x.getAttribute('data-hovercard-id') || x.getAttribute('email'),
        x.getAttribute('data-name') || x.getAttribute('name') || (x.childElementCount ? '' : x.textContent), fieldOf(x));
    }
    // Older Gmail keeps the addresses in hidden form fields ("Jane Doe <jane@x.com>, ...").
    for (const x of box.querySelectorAll('textarea[name="to"], textarea[name="cc"], textarea[name="bcc"], input[type="hidden"][name="to"], input[type="hidden"][name="cc"], input[type="hidden"][name="bcc"]')) {
      for (const part of String(x.value || '').split(/[,;]/)) {
        const m = part.match(EMAILS);
        if (m) add(m[0], part.replace(/<[^>]*>|"/g, ''), x.getAttribute('name'));
      }
    }
    return [...found.values()].filter(r => !isOwn(r.email));
  }
  // {first} only for exactly one external To recipient (all external ones when To/Cc can't be told apart);
  // {company} when those recipients agree on one known company.
  function varsFor(st) {
    const ext = recipients(st);
    const main = ext.some(r => r.field) ? ext.filter(r => r.field === 'to') : ext;
    const one = main.length === 1 ? main[0] : null;
    const cos = [...new Set(main.map(r => companyOf(r.email)))];
    return {
      first: one ? String(entry(one.email)[0] || '').trim() || firstName(one.name, one.email) : '',
      company: cos.length === 1 ? cos[0] : '',
      me: String(settings.me || '').trim(),
      link: String(settings.link || '').trim()
    };
  }

  /* ---------------- Text ---------------- */
  // Text of root without subtrees matching skip, "\n" around blocks; stops after max characters.
  function textOf(root, skip, max) {
    let out = '';
    (function walk(n) {
      for (let c = n.firstChild; c && out.length < max; c = c.nextSibling) {
        if (c.nodeType === 3) out += c.data;
        else if (c.nodeType === 1 && !INVISIBLE.test(c.tagName) && !c.hasAttribute('data-pgx') && !c.matches(skip)) {
          if (c.tagName === 'BR') { out += '\n'; continue; }
          const block = BLOCK.test(c.tagName);
          if (block) out += '\n';
          walk(c);
          if (block) out += '\n';
        }
      }
    })(root);
    return out;
  }
  // The new part of a message: lines above the first quote header ("On ... wrote:", "From: ... Sent:", "> ").
  function newPart(text) {
    const lines = text.split('\n'), keep = [];
    for (let i = 0; i < lines.length; i++) {
      const l = lines[i].trim();
      if (/^>/.test(l) || /^-{2,}\s*(?:original|forwarded) message/i.test(l) || /^_{8,}$/.test(l) ||
          (l.length < 400 && /\b(?:wrote|a écrit|schrieb|escribió|ha scritto|escreveu|skrev|schreef)\s*:$/i.test(l)) ||
          (/^from:\s*\S/i.test(l) && lines.slice(i + 1, i + 6).some(x => /^\s*(?:sent|date|to|subject|cc):/i.test(x)))) break;
      keep.push(l);
    }
    return keep.join('\n').replace(/\s+/g, ' ').trim().slice(0, 1500);
  }
  const esc = s => s.replace(/[&<>"']/g, c => '&#' + c.charCodeAt(0) + ';');
  const toHtml = text => text.split('\n').map(l => esc(l).replace(/ {2}/g, ' &nbsp;')).join('<br>');

  /* ---------------- Compose bar ---------------- */
  function makeBar(ed) {
    const btn = el('button', { type: 'button', class: 'pgx-btn', 'aria-haspopup': 'menu', 'aria-expanded': 'false', 'aria-label': 'Prospector templates', title: 'Prospector templates' }, 'Templates');
    const warn = el('span', { class: 'pgx-warn', 'aria-live': 'polite' });
    const bar = el('div', { class: 'pgx pgx-bar' + (isDark(ed) ? ' pgx-dark' : ''), 'data-pgx': true }, btn, warn);
    const st = { ed, bar, btn, warn, box: null, key: null, placed: [], off: false };
    bar.addEventListener('mousedown', e => e.preventDefault()); // keep the caret in the editor
    btn.addEventListener('click', e => (menu && menu.st === st ? closeMenu() : openMenu(st, e.detail === 0)));
    return st;
  }
  // Put the bar just above its editor. Gives up if Gmail keeps removing it (no tug of war with the page).
  function place(st) {
    const now = Date.now();
    st.placed = st.placed.filter(t => now - t < 10000);
    if (st.placed.length >= 5) { st.off = true; st.bar.remove(); return; }
    st.placed.push(now);
    st.ed.parentNode.insertBefore(st.bar, st.ed);
  }
  function warn(st) {
    const dnc = recipients(st).filter(r => dncHit(settings.dnc, r.email)).map(r => r.email);
    const subj = st.box && st.box.querySelector(SUBJECT);
    const ph = placeholdersIn(textOf(st.ed, QUOTED, 100000) + '\n' + (subj ? subj.value : ''));
    const parts = [];
    if (dnc.length) parts.push('Do-not-contact: ' + dnc.join(', '));
    if (ph.length) parts.push('Fill in ' + ph.join(' '));
    const key = parts.join('\n');
    if (key === st.key) return;
    st.key = key;
    st.warn.replaceChildren(...parts.map(p => el('span', { class: 'pgx-w' }, p)));
    st.bar.classList.toggle('pgx-bad', parts.length > 0);
  }
  function composePass() {
    const found = new Set(document.querySelectorAll(EDITOR));
    for (const [ed, st] of eds) if (!found.has(ed)) drop(st);
    for (const ed of found) {
      if (/^#settings/.test(location.hash) && ed.closest('[role="main"]')) continue; // signature / vacation editors
      let st = eds.get(ed);
      if (!st) eds.set(ed, st = makeBar(ed));
      if (st.off) continue;
      if (st.bar.parentNode !== ed.parentNode || st.bar.nextElementSibling !== ed) place(st);
      if (!st.box || !st.box.isConnected || !st.box.contains(ed)) st.box = composeOf(ed);
      warn(st);
    }
  }
  function drop(st) {
    if (menu && menu.st === st) closeMenu();
    st.bar.remove();
    eds.delete(st.ed);
  }

  /* ---------------- Templates menu ---------------- */
  function openMenu(st, viaKeyboard) {
    closeMenu();
    const list = parseTemplates(settings.templates);
    const m = el('div', { class: 'pgx pgx-menu' + (st.bar.classList.contains('pgx-dark') ? ' pgx-dark' : ''), role: 'menu', 'aria-label': 'Prospector templates', 'data-pgx': true });
    if (!list.length) m.append(el('div', { class: 'pgx-empty' }, 'No templates yet. Add them in Prospector settings.'));
    for (const t of list) {
      const b = el('button', { type: 'button', class: 'pgx-item', role: 'menuitem' }, el('span', { class: 'pgx-name' }, t.name), t.subject ? el('span', { class: 'pgx-sub' }, t.subject) : null);
      b.addEventListener('click', () => { closeMenu(); insert(st, t); });
      m.append(b);
    }
    m.addEventListener('mousedown', e => e.preventDefault());
    m.addEventListener('keydown', menuKeys);
    document.body.append(m);
    menu = { el: m, st };
    st.btn.setAttribute('aria-expanded', 'true');
    position();
    document.addEventListener('mousedown', outside, true);
    document.addEventListener('keydown', onEscape, true);
    document.addEventListener('scroll', position, true);
    window.addEventListener('resize', closeMenu);
    window.addEventListener('blur', closeMenu);
    if (viaKeyboard) { const first = m.querySelector('.pgx-item'); if (first) first.focus(); }
  }
  function closeMenu() {
    if (!menu) return;
    const { el: m, st } = menu;
    menu = null;
    document.removeEventListener('mousedown', outside, true);
    document.removeEventListener('keydown', onEscape, true);
    document.removeEventListener('scroll', position, true);
    window.removeEventListener('resize', closeMenu);
    window.removeEventListener('blur', closeMenu);
    m.remove();
    st.btn.setAttribute('aria-expanded', 'false');
  }
  // Fixed position next to the button (below, or above when there is no room), so compose overflow can't clip it.
  function position() {
    if (!menu) return;
    const { el: m, st } = menu, r = st.btn.getBoundingClientRect();
    if (!st.btn.isConnected || (!r.width && !r.height)) return closeMenu();
    const h = m.offsetHeight, w = m.offsetWidth;
    let top = r.bottom + 4;
    if (top + h > innerHeight - 8 && r.top - 4 - h >= 8) top = r.top - 4 - h;
    m.style.top = Math.max(8, Math.min(top, innerHeight - h - 8)) + 'px';
    m.style.left = Math.max(8, Math.min(r.left, innerWidth - w - 8)) + 'px';
  }
  function outside(e) {
    if (menu && !menu.el.contains(e.target) && !menu.st.btn.contains(e.target)) closeMenu();
  }
  function onEscape(e) {
    if (!menu || e.key !== 'Escape') return;
    e.preventDefault();
    e.stopPropagation();
    const st = menu.st, back = menu.el.contains(document.activeElement);
    closeMenu();
    if (back) st.btn.focus();
  }
  function menuKeys(e) {
    const items = [...menu.el.querySelectorAll('.pgx-item')];
    const go = i => { e.preventDefault(); if (items.length) items[(i + items.length) % items.length].focus(); };
    const at = items.indexOf(document.activeElement);
    if (e.key === 'ArrowDown') go(at + 1);
    else if (e.key === 'ArrowUp') go(at - 1);
    else if (e.key === 'Home') go(0);
    else if (e.key === 'End') go(items.length - 1);
    else if (e.key === 'Tab') closeMenu();
    e.stopPropagation(); // keep Gmail's keyboard shortcuts out of the menu
  }

  /* ---------------- Insert a template ---------------- */
  async function insert(st, t) {
    const ed = st.ed, sel = getSelection();
    if (!ed.isConnected) return;
    const range = sel.rangeCount ? sel.getRangeAt(0) : null;
    const atCaret = document.activeElement === ed && range && ed.contains(range.startContainer) && ed.contains(range.endContainer);
    if (!atCaret) {
      ed.focus({ preventScroll: true });
      await new Promise(r => setTimeout(r)); // let Gmail turn a half-typed address into a chip first
      if (!ed.isConnected) return;
      sel.removeAllRanges();
      sel.addRange(startOf(ed));
    }
    st.box = composeOf(ed);
    const v = varsFor(st), text = fillVars(t.body, v);
    const start = sel.getRangeAt(0).cloneRange();
    start.collapse(true);
    let done = false;
    try { done = document.execCommand('insertHTML', false, toHtml(text)); } catch (_) { /* fall back below */ }
    if (!done) document.execCommand('insertText', false, text);
    const subj = st.box && st.box.querySelector(SUBJECT);
    if (t.subject && subj && !subj.value.trim() && subj.getClientRects().length) {
      subj.value = fillVars(t.subject, v).replace(/\s+/g, ' ').trim();
      subj.dispatchEvent(new Event('input', { bubbles: true }));
      subj.dispatchEvent(new Event('change', { bubbles: true }));
    }
    selectPlaceholder(ed, start);
    warn(st);
  }
  // Start of the body: inside the first line, above any quote or signature.
  function startOf(ed) {
    let n = ed;
    while (n.firstChild && n.firstChild.nodeType === 1 && !/^(?:BR|IMG|HR|TABLE|INPUT)$/.test(n.firstChild.tagName) &&
           !n.firstChild.matches(QUOTED + ', [class*="gmail_signature"]')) n = n.firstChild;
    const r = document.createRange();
    r.setStart(n, 0);
    r.collapse(true);
    return r;
  }
  // Select the first unfilled placeholder inside what was just inserted (between start and the caret).
  function selectPlaceholder(ed, start) {
    const sel = getSelection();
    if (!sel.rangeCount) return;
    const end = sel.getRangeAt(0), region = document.createRange();
    try { region.setStart(start.startContainer, start.startOffset); region.setEnd(end.endContainer, end.endOffset); } catch (_) { region.selectNodeContents(ed); }
    if (region.collapsed || !ed.contains(region.commonAncestorContainer)) region.selectNodeContents(ed);
    const re = new RegExp(PLACEHOLDER_SRC, 'g'), walk = document.createTreeWalker(ed, NodeFilter.SHOW_TEXT);
    for (let n; (n = walk.nextNode());) {
      if (!region.intersectsNode(n)) continue;
      re.lastIndex = 0;
      for (let m; (m = re.exec(n.data));) {
        if (region.comparePoint(n, m.index) < 0) continue;
        if (region.comparePoint(n, m.index + m[0].length) > 0) return;
        const r = document.createRange();
        r.setStart(n, m.index);
        r.setEnd(n, m.index + m[0].length);
        sel.removeAllRanges();
        sel.addRange(r);
        return;
      }
    }
  }

  /* ---------------- Opened messages ---------------- */
  function analyze(body) {
    const msg = body.closest('.adn');
    const s = msg && [...msg.querySelectorAll(SENDER)].find(x => !body.contains(x));
    const email = s ? String(s.getAttribute('email') || '').trim().toLowerCase() : '';
    if (!isEmail(email) || !body.firstChild) return null; // not rendered yet: try again on a later pass
    const name = String(s.getAttribute('name') || s.textContent || '').replace(/\s+/g, ' ').trim();
    return { email, name: name.toLowerCase() === email ? '' : name, removal: REMOVAL.test(newPart(textOf(body, NOT_NEW, 4000))) };
  }
  function msgPass() {
    for (const body of document.querySelectorAll(BODY)) {
      let st = msgs.get(body);
      if (!st) {
        const info = analyze(body);
        if (!info) continue;
        msgs.set(body, st = { info, wrap: null, key: '', placed: [], off: false, added: false, drafted: false, dncErr: '', draftErr: '' });
      }
      renderMsg(body, st);
    }
  }
  function renderMsg(body, st) {
    if (st.off) return;
    const { email, removal } = st.info;
    const show = !isOwn(email) && !AUTOMATED.test(email.split('@')[0]);
    const ask = show && removal && (st.added || !dncHit(settings.dnc, email));
    const key = show ? [ask ? (st.added ? 'added' : 'ask:' + st.dncErr) : '', st.drafted ? 'drafted' : 'draft:' + st.draftErr].join('|') : '';
    if (key !== st.key) {
      if (st.wrap) st.wrap.remove();
      st.wrap = key ? buildMsg(body, st, ask) : null;
      st.key = key;
    }
    if (!st.wrap || (st.wrap.parentNode === body.parentNode && st.wrap.nextElementSibling === body)) return;
    const now = Date.now();
    st.placed = st.placed.filter(t => now - t < 10000);
    if (st.placed.length >= 5) { st.off = true; st.wrap.remove(); return; }
    st.placed.push(now);
    body.parentNode.insertBefore(st.wrap, body);
  }
  function buildMsg(body, st, ask) {
    const { email, name } = st.info, who = name || email;
    const wrap = el('div', { class: 'pgx pgx-msg' + (isDark(body) ? ' pgx-dark' : ''), 'data-pgx': true });
    wrap.addEventListener('mousedown', e => { if (e.target.closest('button')) e.preventDefault(); });
    if (ask) {
      const row = el('div', { class: 'pgx-ask' });
      if (st.added) row.append(el('span', null, 'Added ' + normDnc(email) + ' to do-not-contact.'));
      else {
        const b = el('button', { type: 'button', class: 'pgx-act' }, 'Add to do-not-contact');
        b.addEventListener('click', () => addDnc(body, st));
        row.append(el('span', { class: 'pgx-ask-text' }, el('b', null, who), name ? ' (' + email + ')' : '', ' may be asking to be removed.'), b);
        if (st.dncErr) row.append(el('span', { class: 'pgx-err' }, st.dncErr));
      }
      wrap.append(row);
    }
    const line = el('div', { class: 'pgx-line' });
    if (st.drafted) line.append(el('span', { class: 'pgx-done' }, 'Added to draft. Open Prospector with ⌘⇧K'));
    else {
      const b = el('button', { type: 'button', class: 'pgx-link' }, 'Prospector: add ' + who + ' to draft');
      b.addEventListener('click', () => addDraft(body, st));
      line.append(b);
      if (st.draftErr) line.append(el('span', { class: 'pgx-err' }, st.draftErr));
    }
    wrap.append(line);
    return wrap;
  }
  async function addDnc(body, st) {
    try {
      const v = normDnc(st.info.email);
      const { dnc } = await chrome.storage.sync.get({ dnc: [] });
      const list = Array.isArray(dnc) ? dnc.slice() : [];
      if (!list.map(normDnc).includes(v)) list.push(v);
      await chrome.storage.sync.set({ dnc: list });
      st.added = true;
      st.dncErr = '';
    } catch (e) {
      if (!alive()) return teardown();
      st.dncErr = 'Could not save: ' + ((e && e.message) || e);
    }
    renderMsg(body, st);
  }
  // Sender -> chrome.storage.local draft. Another prospect (other site, or no shared site) starts a fresh draft
  // that keeps only the sticky fields; a colleague at the same site keeps the company fields.
  async function addDraft(body, st) {
    try {
      const { email, name } = st.info, site = emailDomain(email);
      const got = (await chrome.storage.local.get('draft')).draft;
      const cur = got && typeof got === 'object' ? got : {};
      const has = k => !!String(cur[k] || '').trim(), low = s => String(s || '').trim().toLowerCase();
      const same = has('email') ? low(cur.email) === email : has('person') && !!name && low(cur.person) === low(name);
      let d;
      if (same) d = { ...cur };
      else if (!['site', 'company', 'person', 'email', 'phone', 'linkedin'].some(has)) d = { ...freshDraft(), ...cur };
      else if (site && low(cur.site) === site) { d = { ...cur }; PERSON_KEYS.forEach(k => delete d[k]); }
      else d = freshDraft(cur);
      if (name) d.person = name;
      d.email = email;
      if (site && !d.site) d.site = site;
      const company = companyOf(email);
      if (company) d.company = company;
      await chrome.storage.local.set({ draft: d });
      st.drafted = true;
      st.draftErr = '';
    } catch (e) {
      if (!alive()) return teardown();
      st.draftErr = 'Could not save: ' + ((e && e.message) || e);
    }
    renderMsg(body, st);
  }

  /* ---------------- Passes, events, storage ---------------- */
  function pass() {
    if (dead) return;
    if (!alive()) return teardown();
    passes++;
    // QA hook without touching the DOM: the latest pass count, readable from the page (test/e2e/gmail.spec.js).
    try { performance.clearMarks('prospector:pass'); performance.mark('prospector:pass', { detail: passes }); } catch (_) { /* optional */ }
    refreshOwn();
    composePass();
    msgPass();
  }
  function schedule() {
    if (timer || dead) return;
    timer = setTimeout(() => { timer = 0; lastRun = Date.now(); pass(); }, Math.max(30, lastRun + GAP - Date.now()));
  }
  const ours = n => { const e = n.nodeType === 1 ? n : n.parentElement; return !!(e && e.closest('[data-pgx]')); };
  const foreign = m => {
    if (ours(m.target)) return false;
    const nodes = [...m.addedNodes, ...m.removedNodes];
    return !nodes.every(n => n.nodeType === 1 && n.hasAttribute('data-pgx'));
  };
  const observer = new MutationObserver(list => { if (list.some(foreign)) schedule(); });

  function onInput(e) {
    const t = e.target;
    if (dead || !(t instanceof Element) || ours(t)) return;
    const ed = t.closest(EDITOR);
    const st = ed ? eds.get(ed) : [...eds.values()].find(s => s.box && s.box.contains(t));
    if (st && !st.off) warn(st);
  }
  function onStorage(changes, area) {
    if (dead) return;
    if (!alive()) return teardown();
    const keys = area === 'sync' ? ['templates', 'me', 'link', 'dnc'].filter(k => k in changes) : [];
    if (keys.length) {
      const next = { ...settings };
      for (const k of keys) next[k] = changes[k].newValue === undefined ? DEFAULTS[k] : changes[k].newValue;
      settings = withDefaults(next);
      if (keys.includes('templates')) closeMenu();
    }
    const ppl = area === 'local' && 'people' in changes;
    if (ppl) setPeople(changes.people.newValue);
    if (keys.length || ppl) schedule();
  }
  // The extension was reloaded or removed: stop and take our nodes away (Gmail itself is untouched).
  function teardown() {
    if (dead) return;
    dead = true;
    observer.disconnect();
    clearTimeout(timer);
    closeMenu();
    document.removeEventListener('input', onInput, true);
    try { chrome.storage.onChanged.removeListener(onStorage); } catch (_) { /* context gone */ }
    for (const n of document.querySelectorAll('[data-pgx]')) n.remove();
  }

  Promise.all([getSettings(), chrome.storage.local.get({ people: {} })]).then(([s, local]) => {
    if (dead) return;
    settings = withDefaults(s);
    setPeople(local.people);
    observer.observe(document.documentElement, { childList: true, subtree: true });
    document.addEventListener('input', onInput, true);
    chrome.storage.onChanged.addListener(onStorage);
    pass();
  }).catch(() => { /* extension context gone before start */ });
})();
