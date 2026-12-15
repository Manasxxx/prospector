// Unit tests for shared.js (pure helpers). Run: node test/unit/shared.test.js
const fs = require('fs'), path = require('path'), vm = require('vm'), a = require('assert');
const ctx = { chrome: {}, console, URL, Intl, Date, decodeURIComponent };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(path.join(__dirname, '../../shared.js'), 'utf8'), ctx);
const S = new Proxy({}, { get: (_, k) => vm.runInContext(k, ctx) });

a.equal(S.vendorFor('https://cdn.shopify.com/s/files/1/x.js').name, 'Shopify');
a.equal(S.vendorFor('http://localhost:8123/cdn/shop/t/1/a.js').name, 'Shopify');
a.equal(S.vendorFor('https://config.gorgias.chat/bundle.js').name, 'Gorgias');
a.equal(S.vendorFor('https://gorgias.chat/x').name, 'Gorgias');
a.equal(S.vendorFor('https://static.zdassets.com/ekr/snippet.js?key=1').name, 'Zendesk');
a.equal(S.vendorFor('https://example.com/static/version1700000000/frontend/x.js').name, 'Magento');
a.equal(S.vendorFor('https://example.com/app.js'), undefined);
a.equal(S.vendorFor('https://notgorgias.chat.evil.com/x'), undefined);
const d = S.detectHtml('<script src="//brand.com/cdn/shop/t/2/assets/a.js"></script><script src="https://config.gorgias.chat/x"></script><script src=https://code.tidio.co/abc.js></script>');
a.deepEqual([d.p, d.k, d.h.join()], ['Shopify', 'shop', 'Gorgias,Tidio']);
a.equal(S.fitOf(d).level, 'fit');
const c = S.contactsFrom(S.htmlText('<a href="mailto:Hello@Brand.com?subject=x">mail</a> call <a href="tel:+1-310-709-2393">us</a> or (512) 555-0199. img logo@2x.png sku 2026-12-15 x 1234567890123456789'));
a.deepEqual(c.emails, ['hello@brand.com']);
a.deepEqual(c.phones, ['+1-310-709-2393', '(512) 555-0199']);
a.equal(S.companyFrom('Shop Sweaters | Ugly Christmas Sweater', '', 'uglychristmassweater.com'), 'Ugly Christmas Sweater');
a.equal(S.companyFrom('Home – Acme', 'Acme Socks', 'acme.com'), 'Acme Socks');
a.equal(S.companyFrom('', '', 'jenny-bird.com'), 'Jenny-bird');
const t = S.parseTemplates(S.DEFAULT_TEMPLATES);
a.equal(t.length, 4); a.equal(t[0].subject, 'Great speaking with you, {first}'); a.ok(t[0].body.startsWith('Hi {first},'));
a.equal(S.fillVars('Hi {first} at {company} {link}', { first: 'Mark', company: '' }), 'Hi Mark at {company} {link}');
a.deepEqual(S.placeholdersIn('a {company} b {link} {company}'), ['{company}', '{link}']);
a.equal(S.firstName('Mark Smith', 'mark@x.com'), 'Mark');
a.equal(S.firstName('', 'jesse.greer@m.com'), 'Jesse');
a.equal(S.firstName('', 'rkang@x.com'), '');
a.equal(S.firstName('mark@x.com', 'info.team@x.com'), '');
a.ok(S.dncHit(['ha.com'], 'jayg@ha.com')); a.ok(S.dncHit(['ha.com'], 'shop.ha.com')); a.ok(!S.dncHit(['ha.com'], 'aha.com')); a.ok(S.dncHit(['jayg@ha.com'], 'JayG@ha.com'));
a.equal(S.normDnc(' Jay G <JayG@HA.com> '), 'jayg@ha.com'); a.equal(S.normDnc('https://www.Brand.com/pages/x'), 'brand.com'); a.equal(S.normDnc('brand.com'), 'brand.com');
a.deepEqual(S.keysFor({ email: 'Laurie@1800battery.com', company: '1800 Battery, Inc.', linkedin: 'https://www.linkedin.com/in/lauriechampagne/', site: 'www.1800battery.com' }),
  ['e:laurie@1800battery.com', 'd:1800battery.com', 'c:1800battery', 'l:lauriechampagne']);
a.deepEqual(S.keysFor({ email: 'x@gmail.com', company: 'Co' }), ['e:x@gmail.com']);
a.equal(S.companyKey('Costco'), 'costco');
a.equal(S.zoneFor('Roseville, Minnesota'), 'America/Chicago'); a.equal(S.zoneFor('Austin, TX'), 'America/Chicago');
a.equal(S.zoneFor('London'), 'Europe/London'); a.equal(S.zoneFor('Brooklyn, NY, USA'), 'America/New_York'); a.equal(S.zoneFor('Mars'), '');
a.ok(/\d/.test(S.localTime('America/New_York')));
a.equal(S.inCallWindow('America/New_York', '09:00-17:00', new Date('2026-12-15T15:00:00Z')), true);
a.equal(S.inCallWindow('America/New_York', '09:00-17:00', new Date('2026-12-19T15:00:00Z')), false);
a.equal(S.addBusinessDays(2, new Date(2026, 11, 18)), '2026-12-22'); a.equal(S.addBusinessDays(0, new Date(2026, 11, 18)), '2026-12-18');
const row = S.toRow({ company: 'Acme', site: 'acme.com', stack: 'Shopify, Gorgias', comments: 'met at Amplify', source: 'Organic' }, { owner: 'Manas' }, '2026-12-15');
a.equal(row['Comments'], 'met at Amplify | Website: acme.com (Shopify, Gorgias)'); a.equal(row['SDR Owner'], 'Manas'); a.equal(row['Lead Stage'], 'New'); a.equal(row['Create Date'], '2026-12-15');
const m = S.mergeCtx({ source: 'Organic' }, { host: 'acme.com', site: { p: 'Shopify', k: 'shop', h: ['Gorgias'] }, page: { kind: 'site', company: 'Acme' } });
a.equal(m.d.company, 'Acme'); a.equal(m.d.stack, 'Shopify, Gorgias');
const m2 = S.mergeCtx(m.d, { host: 'other.com', site: {}, page: { kind: 'site', company: 'Other' } });
a.ok(m2.offer && m2.offer.d.site === 'other.com' && m2.offer.d.source === 'Organic' && !m2.offer.d.person);
const m3 = S.mergeCtx(m.d, { page: { kind: 'linkedin', person: 'Anne N', designation: 'COO', linkedin: 'https://www.linkedin.com/in/anne/' } });
a.equal(m3.d.person, 'Anne N'); a.equal(m3.d.company, 'Acme');
const m4 = S.mergeCtx(m3.d, { page: { kind: 'linkedin', person: 'Bob', linkedin: 'https://www.linkedin.com/in/bob/' } });
a.ok(m4.offer && m4.offer.d.person === 'Bob');
// LinkedIn profile text -> title, company, city (text lines, no class names)
const card = ['Divya Jain', 'Divya Jain', 'She/Her', '· 2nd', 'Head of Customer Experience at Bright Socks', 'Talks about #cx', 'Bright Socks',
  'Delhi University', 'New Delhi, Delhi, India', '·', 'Contact info', '500+ connections', 'Message', 'Connect', 'More'];
a.deepEqual(S.liProfile({ person: 'Divya Jain', card, cur: 'Current company: Bright Socks. Click to skip to experience card',
  exp: ['Experience', 'Experience', 'Head of Customer Experience', 'Bright Socks · Full-time', 'Bright Socks · Full-time', 'Jan 2023 - Present · 2 yrs'] }),
  { headline: 'Head of Customer Experience at Bright Socks', designation: 'Head of Customer Experience', company: 'Bright Socks', city: 'New Delhi, Delhi, India' });
a.deepEqual(S.liProfile({ person: 'Sam Lee', card: ['Sam Lee', '· 3rd+', 'Helping D2C brands | Ex-Amazon', 'Austin, Texas, United States', 'Contact info'],
  exp: ['Experience', 'Northwind Apparel', 'Full-time · 5 yrs 2 mos', 'Director, Customer Support', 'Full-time', 'Mar 2022 - Present · 2 yrs', 'Manager', '2019 - 2022'] }),
  { headline: 'Helping D2C brands | Ex-Amazon', designation: 'Director, Customer Support', company: 'Northwind Apparel', city: 'Austin, Texas' });
a.deepEqual(S.liProfile({ person: 'D', card: ['D', 'Life Coach | ICF ACC', 'Mumbai, Maharashtra, India', 'Contact info'], exp: ['Experience', 'Founder', 'D Coaching', 'Jan 2019 - Present'] }),
  { headline: 'Life Coach | ICF ACC', designation: 'Founder', company: 'D Coaching', city: 'Mumbai, Maharashtra, India' });
a.deepEqual(S.liProfile({ person: 'X', headline: 'Founder @Acme Labs | ex-Google' }), { headline: 'Founder @Acme Labs | ex-Google', designation: 'Founder', company: 'Acme Labs', city: '' });
a.equal(S.liProfile({ person: 'Y', card: ['Y', 'CX leader', 'Contact info'], exp: ['Head of CX', 'Zeta · Full-time', '2019 - 2023'] }).company, '', 'past roles are not the current company');
a.equal(S.liProfile({ person: 'Y', card: ['Y', 'CX leader', 'Contact info'] }).city, '', 'the headline is never the city');
a.equal(S.liProfile({ person: 'Y', card: ['Y', 'She/Her · 2nd', 'CX leader', 'Bengaluru, Karnataka, India · Contact info'] }).city, 'Bengaluru, Karnataka, India', 'location on the Contact info line');
a.equal(S.liProfile({ person: 'Y', card: ['Y She/Her · 2nd', 'CX leader'] }).headline, 'CX leader', 'name line with pronouns is skipped');
a.equal(S.liProfile({ person: 'Y', exp: ['ExperienceExperience', 'Head of CX', 'Zeta · Full-time', 'Jan 2024 - Present'] }).company, 'Zeta', 'doubled heading');
a.equal(S.liProfile({ person: 'V', headline: 'Helping brands at scale' }).company, '', 'lower-case "at x" is not a company');
a.deepEqual(S.liProfile({ person: 'Z', desc: 'Experience: Kestrel Goods · Education: NYU · Location: Brooklyn, New York · 500+ connections' }),
  { headline: '', designation: '', company: 'Kestrel Goods', city: 'Brooklyn, New York' });
const m5 = S.mergeCtx({ company: 'Acme' }, { page: { kind: 'linkedin', person: 'Cy', company: 'Acme Inc', city: 'Austin, Texas', linkedin: 'https://www.linkedin.com/in/cy/' } });
a.deepEqual([m5.d.company, m5.d.city], ['Acme', 'Austin, Texas'], 'site company stays, empty city fills');
const m6 = S.mergeCtx(m5.d, { page: { kind: 'linkedin', person: 'Di', company: 'Zeta', linkedin: 'https://www.linkedin.com/in/di/' } });
a.deepEqual([m6.offer.d.person, m6.offer.d.company, m6.offer.d.city], ['Di', 'Zeta', 'Austin, Texas'], 'switching profile brings its company');
// Daily numbers: roll-over, 35-day cap, the 1.2.0 shape, person keys, the copyable report.
const r0 = S.rollStats(null, '2026-12-15');
a.deepEqual([r0.date, r0.calls, r0.people, r0.days], ['2026-12-15', 0, [], {}]);
const r1 = S.rollStats({ date: '2026-12-14', logged: 2, calls: 5, people: ['a', 'b'], days: { '2026-12-11': { calls: 3 }, bad: { calls: 1 } } }, '2026-12-15');
a.deepEqual([r1.calls, r1.days['2026-12-14'].calls, r1.days['2026-12-14'].people, Object.keys(r1.days).sort()], [0, 5, ['a', 'b'], ['2026-12-11', '2026-12-14']]);
const many = { date: '2026-12-15', days: {} };
for (let i = 1; i <= 40; i++) many.days[S.today(new Date(2026, 9, i))] = { calls: i };
const r2 = S.rollStats(many, '2026-12-15');
a.deepEqual([Object.keys(r2.days).length, Object.keys(r2.days).sort()[0]], [35, '2026-10-06'], 'keeps the last 35 days');
const r3 = S.rollStats({ date: '2026-12-15', logged: 3, calls: 12 }, '2026-12-15');
a.deepEqual([r3.logged, r3.calls, r3.connects, r3.people], [3, 12, 0, []], 'the 1.2.0 shape still counts');
a.deepEqual([S.personKey({ email: ' Jo@X.com ' }), S.personKey({ linkedin: 'https://www.linkedin.com/in/Jo-B/' }), S.personKey({ company: 'Acme', person: 'Jo' }), S.personKey({})], ['jo@x.com', 'jo-b', 'acme|jo', '']);
a.deepEqual(S.OUTCOMES.map(o => o.counts.join('+')), ['calls', 'calls', 'calls+connects', 'calls+connects+booked', 'calls+connects', 'touches', '']);
const wk = { date: '2026-12-16', calls: 10, connects: 2, booked: 1, touches: 3, logged: 4, people: ['a', 'b', 'c'],
  days: { '2026-12-15': { calls: 5, connects: 1, people: ['a', 'd'] }, '2026-12-14': { calls: 1, people: ['e'] }, '2026-12-13': { calls: 50, people: ['z'] } } };
a.equal(S.statsReport(wk, new Date(2026, 11, 16, 20)),
  'Wed 16 Dec: 10 dials to 3 people, 2 connects (20% of dials), 1 meeting booked, 3 email/LinkedIn touches, 4 new leads logged.\n' +
  'Week so far (from Mon 14 Dec): 16 dials to 5 people, 3 connects (19% of dials), 1 meeting booked, 3 email/LinkedIn touches, 4 new leads logged.');
a.equal(S.statsReport(null, new Date(2026, 11, 16)).split('\n')[0], 'Wed 16 Dec: 0 dials, 0 connects, 0 meetings booked, 0 email/LinkedIn touches, 0 new leads logged.');
a.match(S.statsReport(wk, new Date(2026, 11, 20)), /^Sun 20 Dec: 0 dials,[^\n]*\nWeek so far \(from Mon 14 Dec\): 16 dials to 5 people/, 'Sunday still belongs to the week from Monday');
// Call cadence and the newer helpdesks.
a.deepEqual([S.parseCadence('1, 2, 4, 7'), S.parseCadence('7 4;2,1,1'), S.parseCadence(''), S.parseCadence('3'), S.parseCadence('1, two'), S.parseCadence('0, 2')], [[1, 2, 4, 7], [1, 2, 4, 7], null, null, null, null]);
a.deepEqual([0, 1, 2, 3, 9].map(n => S.cadenceGap('1, 2, 4, 7', n, 5)), [1, 2, 3, 3, 3], 'gap after the 1st..4th call, then the last gap repeats');
a.deepEqual([S.cadenceGap('', 2, 5), S.cadenceGap('oops', 0, 2), S.cadenceGap('1,3', undefined, 9)], [5, 2, 2]);
a.equal(S.vendorFor('https://sierra.chat/web-sdk/0.1/embed-chat-launcher.js').name, 'Sierra');
a.equal(S.vendorFor('https://eu.sierra.chat/-/api/events').name, 'Sierra');
a.equal(S.vendorFor('https://decagon.ai/_next/static/chunks/a.js').name, 'Decagon');
a.equal(S.vendorFor('https://cdn.richpanel.com/js/richpanel-root.js').name, 'Richpanel');
a.deepEqual(S.detectHtml('<script src="https://sierra.chat/agent/x/embed"></script>').h, ['Sierra']);
console.log('shared.test.js: all assertions passed');
