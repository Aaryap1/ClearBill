/* Regression tests for the matching / duplicate / amount-parsing rules.
 * Uses only synthetic strings — no patient data.      node lib/test_analysis.js
 *
 * Also checks that the older 03_code/matcher.js agrees with the app on the
 * same strings, so the two implementations cannot drift apart silently.
 */
const fs = require('fs');
const path = require('path');
const checks = require('./checks.js');

let pass = 0, fail = 0;
const ok = (c, m, extra) => { if (c) { pass++; console.log('  ok   ' + m); } else { fail++; console.log('  FAIL ' + m + (extra ? '  -> ' + extra : '')); } };

// matcher.js with the table from lookup_table_for_prompt.txt
const matcherPath = path.join(__dirname, '..', '..', '03_code', 'matcher.js');
const tablePath = path.join(__dirname, '..', '..', '03_code', 'lookup_table_for_prompt.txt');
let old = null, oldTable = null;
if (fs.existsSync(matcherPath) && fs.existsSync(tablePath)) {
  old = require(matcherPath);
  oldTable = eval('[' + fs.readFileSync(tablePath, 'utf8').replace(/^\/\/.*$/gm, '') + ']');
}

console.log('== matching: look-alike words must NOT match');
const NO = ['COMBIFLAM', 'COMBIVENT', 'COMBINED SPINAL EPIDURAL', 'APRONAX', 'LOCAL ANAESTHETIC INJECTION',
  'ANAESTHETIC CHARGES', 'LIQUID BANDAGE SPRAY', 'KITCHEN DIET', 'SKIT', 'IVF NS 500ML',
  'LUMBAR INTERBODY SPACER CAGE', 'ANTIBIOTIC CEMENT SPACER KNEE'];
for (const s of NO) {
  const m = checks.bestMatch(s);
  ok(!m, '"' + s + '" is not flagged', m ? 'matched ' + m.e.item : '');
  if (old) { const o = old.bestMatch(s, oldTable); ok(!o, '  matcher.js agrees for "' + s + '"', o ? 'matched ' + o.entry.item : ''); }
}

console.log('== matching: real non-payable items still match');
// Items now correctly cited under IRDAI Lists II-IV (Tooth Brush, Name Tag, Comb,
// Apron, Identification Band, Admission Kit, Gowns, Admission Services) moved out
// of this List-I list on 27 Sep 2026 - see the "Lists II-IV" section below.
const YES = ['MEDICO-LEGAL CASE CHARGES', 'AESTHETIC SURGERY', 'IVF TREATMENT CYCLE', 'INHALER SPACER'];
for (const s of YES) {
  const m = checks.bestMatch(s);
  ok(!!m, '"' + s + '" is flagged', m ? '' : 'no match');
  if (old) { const o = old.bestMatch(s, oldTable); ok(!!o && (!m || o.entry.item === m.e.item), '  matcher.js agrees for "' + s + '"', o ? o.entry.item + ' vs ' + (m && m.e.item) : 'no match'); }
}

console.log('== amounts: parsing');
const P = (v) => checks.parseAmount ? checks.parseAmount(v) : null;
ok(P('1,260.00').n === 1260, '"1,260.00" reads as 1260');
ok(P('₹ 500').n === 500, '"₹ 500" reads as 500');
ok(P('Rs. 75.5').n === 75.5, '"Rs. 75.5" reads as 75.5');
ok(P(42).n === 42 && !P(42).bad, 'a plain number is kept');
ok(P(null).n === null && !P(null).bad && P('').n === null && !P('').bad, 'blank/null is missing, not unreadable');
ok(P('(63.27)').bad && P('63.27 CR').bad && P('abc').bad, 'ambiguous text ("(63.27)", "63.27 CR") is counted unreadable, not guessed');

console.log('== duplicates: zero rows, reversals, real repeats');
const A = (rows) => checks.analyse({ header: {}, line_items: rows.map(([item, total]) => ({ item, quantity: 1, total })) });
ok(A([['X', 0], ['X', 0]]).dups.length === 0, 'two zero rows are layout, not a duplicate');
ok(A([['X', null], ['X', null]]).dups.length === 0, 'two missing amounts are not a duplicate');
ok(A([['', 50], ['', 50]]).dups.length === 0, 'blank item names are not a duplicate');
ok(A([['Injection', 100], ['Injection', 100]]).dups.length === 1, 'same item, same amount twice is flagged');
ok(A([['Injection', 100], ['Injection', 100]]).dups[0].n === 2, '...with a count of 2');
ok(A([['Injection', 100], ['Injection', 100], ['Injection', -100]]).dups.length === 0, 'a charge reversed by a matching negative line is netted out');
ok(A([['Injection', 100], ['Injection', 100], ['Injection', 100], ['Injection', -100]]).dups.length === 1, 'three charges and one reversal still leave a repeat');
ok(A([['Discount', -50], ['Discount', -50]]).dups.length === 0, 'two identical credit lines are not a duplicate charge');
ok(A([['Injection', 100], ['Injection', 101]]).dups.length === 0, 'different amounts are not a duplicate');
ok(A([['Injection', '1,260.00'], ['injection ', 1260]]).dups.length === 1, 'formatted and plain amounts of the same charge are one group');

console.log('== unreadable amounts are counted, not treated as 0');
{
  const r = A([['Bed', '(63.27)'], ['Drug', 40]]);
  ok(r.unreadable === 1, 'one unreadable amount is reported');
  ok(r.lineSum === 40, 'the unreadable amount is left out of the sum rather than guessed');
  ok(A([['Bed', 10], ['Drug', 40]]).unreadable === 0, 'clean bills report zero unreadable');
}

console.log('== NPPA: conservative-only');
const N = (item, rate, now) => checks.analyse({ header: {}, line_items: [{ item, quantity: 1, rate, total: rate }] }, now);
const before = new Date('2026-09-21'), after = new Date('2027-01-16');
ok(N('Drug eluting stent', 39186.03, before).nppa.length === 0 && N('Drug eluting stent', 39186.03, before).nppaGst.length === 0, 'a stent at exactly the ceiling is never flagged');
ok(N('Drug eluting stent', 30000, before).nppa.length === 0, 'a stent below the ceiling is never flagged');
{ const r = N('Drug eluting stent', 41000, before); ok(r.nppa.length === 0 && r.nppaGst.length === 1, 'just above the ceiling (within 5%) is only "check GST", not a finding'); }
{ const r = N('Drug eluting stent', 39186.03 * 1.05, before); ok(r.nppa.length === 0 && r.nppaGst.length === 1, 'exactly ceiling x 1.05 is still "check GST"'); }
{ const r = N('Drug eluting stent', 45000, before); ok(r.nppa.length === 1 && r.nppaGst.length === 0, 'well above ceiling plus GST is flagged'); }
ok(N('Hip femoral component', 90000, before).nppa.length === 0, 'a HIP femoral component never gets a knee ceiling');
ok(N('Bipolar femoral component', 90000, before).nppa.length === 0, 'a bipolar femoral component never gets a knee ceiling');
ok(N('Knee femoral component', 90000, before).nppa.length === 1, 'a knee femoral component is still checked');
ok(N('Knee femoral component', 90000, before).nppaStale === false, 'knee ceilings are not marked stale before 15 Jan 2027');
{ const r = N('Knee femoral component', 90000, after); ok(r.nppa.length === 0 && r.nppaKneeDated === 1, 'after 15 Jan 2027 (no bill date) a knee implant is not compared at all, instead of being flagged against a ceiling that may have lapsed (R18)'); }
ok(N('Drug eluting stent', 45000, after).nppaStale === false, 'stent ceilings (open-ended from 1 Apr 2026) are not marked stale');

console.log('== recon: not compared is not clear');
ok(checks.analyse({ header: {}, line_items: [{ item: 'X', total: 10 }] }).reconCompared === false, 'no printed total => reconCompared is false');
ok(checks.analyse({ header: { gross_amount: 10 }, line_items: [{ item: 'X', total: 10 }] }).reconCompared === true, 'a printed total that matches => compared and no gap');
ok(checks.analyse({ header: { gross_amount: '(10)' }, line_items: [{ item: 'X', total: 10 }] }).reconCompared === false, 'an unreadable printed total => not compared');

console.log('== partial uploads');
ok(checks.analyse({ header: {}, line_items: [{ item: 'X', total: 1 }], _pageCount: 1 }).partial === true, 'one page uploaded is flagged partial');
ok(checks.analyse({ header: {}, line_items: [{ item: 'X', total: 1 }], _pageCount: 3, _rejected: 0 }).partial === false, 'three pages read is not partial');
ok(checks.analyse({ header: {}, line_items: [{ item: 'X', total: 1 }], _pageCount: 3, _rejected: 1 }).partial === true, 'a rejected page is flagged partial');

console.log('== mergePages: gross and section totals');
{
  const src = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const m = src.match(/function mergePages\(pages\)\{[\s\S]*?\r?\n\}\r?\n/);
  const mergePages = new Function('parseAmount', m[0] + '; return mergePages;')(checks.parseAmount);
  const pg = (gross, rows, sub) => ({ header: { gross_amount: gross }, line_items: rows.map(t => ({ item: 'I', total: t })), printed_subtotals: sub || {} });
  ok(mergePages([pg(100, [40]), pg(100, [60])]).header.gross_amount === 100, 'the same gross on every page is kept');
  ok(mergePages([pg(40, [40]), pg(100, [60])]).header.gross_amount === 100, 'a gross that reconciles with all the lines beats the first page\'s figure');
  ok(mergePages([pg(55, [40]), pg(77, [60])]).header.gross_amount === null, 'conflicting grosses with none reconciling => none used (not compared)');
  ok(mergePages([pg(null, [40]), pg(100, [60])]).header.gross_amount === 100, 'a gross only on a later page is still found');
  const s = mergePages([pg(null, [1], { Room: 100 }), pg(null, [1], { Room: 200 })]).printed_subtotals;
  ok(!('Room' in s), 'two different printed subtotals for one section => neither is trusted');
  ok(mergePages([pg(null, [1], { Room: 100 }), pg(null, [1], { Room: 100 })]).printed_subtotals.Room === 100, 'identical repeats are kept');
}

console.log('== credit lines: a refund is not a charge to explain');
const L1 = (rows) => checks.analyse({ header: {}, line_items: rows.map(([item, total, extra]) => ({ item, quantity: 1, total, ...(extra || {}) })) });
ok(L1([['Gloves Examination', 200], ['Gloves Examination refund', -200]]).exact.length === 0, 'a charge and its equal refund are both left out of the flagged list');
ok(L1([['Gloves Examination', 200]]).exact.length === 1, 'the same charge without a refund is still flagged');
ok(L1([['Gloves Examination', 200], ['Gloves Examination refund', -100]]).exact.length === 1, 'a partial refund does not hide the charge');
{ const r = L1([['Discount on towel', -100]]); ok(r.exact.length === 0 && r.review.length === 0, 'a discount line (negative amount) is never listed as a List I charge'); }
ok(L1([['Gloves Examination', 200], ['Gloves Examination return', -200]]).lineSum === 0, 'the bill total arithmetic still uses every line, credits included');

console.log('== NPPA: sets, packages and mislabelled rates');
const NL = (item, quantity, rate, total) => checks.analyse({ header: {}, line_items: [{ item, quantity, rate, total }] }, new Date('2026-09-25'));
{ const r = NL('TKR SET Femoral component + Tibial component + Insert', 1, 85000, 85000); ok(r.nppa.length === 0 && r.nppaGst.length === 0 && r.nppaSkipped === 1, 'a knee set naming several parts is not compared with one part\'s ceiling (and is counted as skipped)'); }
{ const r = NL('Total Knee Replacement Implant Package (femoral component cobalt chrome)', 1, 60000, 60000); ok(r.nppa.length === 0 && r.nppaSkipped === 1, 'a package line is not compared with a single-part ceiling'); }
ok(NL('Knee femoral component', 1, 90000, 90000).nppa.length === 1, 'a single knee part above its ceiling is still flagged');
ok(NL('Drug eluting stent', 1, 0, 45000).nppa.length === 1, 'a rate of 0 (the extraction placeholder) falls back to total / quantity and the overcharge is still found');
{ const r = NL('Drug eluting stent', 2, 78372.06, 78372.06); ok(r.nppa.length === 0 && r.nppaGst.length === 0, 'a line total copied into the rate column of a 2-stent line does not create a flag'); }
ok(NL('Drug eluting stent', 1, 39000, 39000).nppaCompared === 1 && NL('Bed charges', 1, 100, 100).nppaCompared === 0, 'the report knows whether any implant line was actually compared');

console.log('== amounts and languages');
ok(checks.analyse({ header: {}, line_items: [{ item: 'X', quantity: '2 Nos', rate: 'Rs 10/-', total: 20 }] }).unreadable === 0, 'quantity and rate text ("2 Nos", "Rs 10/-") is not counted as an unreadable amount');
ok(checks.analyse({ header: {}, line_items: [{ item: 'X', quantity: 1, total: '(20)' }] }).unreadable === 1, 'an unreadable line TOTAL is still counted');
ok(checks.analyse({ header: {}, line_items: [{ item: 'बेड शुल्क', total: 100 }, { item: 'Bed', total: 5 }, { item: 'IV सेट', total: 5 }] }).nonLatin === 1, 'lines written only in Hindi or Marathi are counted (they cannot be matched against the English lists)');

console.log('== IRDAI Lists II-IV: should be in another charge, not a List I match, credit lines skipped');
const S1 = (rows) => checks.analyse({ header: {}, line_items: rows.map(([item, total]) => ({ item, quantity: 1, total })) });
{ const r = S1([['ADMISSION SERVICES 10003', 410]]); ok(r.subsumed.length === 1 && r.subsumed[0].list === 'IV' && r.exact.length === 0, 'an admission-service line is Subsumed (List IV), not List I'); }
{ const r = S1([['SURGICAL BLADE NO.15', 7.1]]); ok(r.subsumed.length === 1 && r.subsumed[0].list === 'III', 'a surgical blade line is Subsumed (List III)'); }
{ const r = S1([['TOOTH BRUSH', 5], ['MEDICAL RECORDS CHARGES', 300]]); ok(r.subsumed.length === 1 && r.exact.length === 1 && r.exact[0].matched === 'Medical Records', 'a Lists-II-IV item and a genuine List I item on the same bill are each reported once, under the right card'); }
{ const r = S1([['ADMISSION KIT', 200], ['ADMISSION KIT refund', -200]]); ok(r.subsumed.length === 0, 'a refunded Subsumed item is left out, the same as a refunded List I item'); }
ok(checks.SUBSUMED.length > 0, 'the Subsumed table is exported');
ok(!checks.bestMatch('ADMISSION SERVICES 10003'), 'raw bestMatch() (List I only) no longer matches an item that moved to Lists II-IV');
ok(checks.bestMatchIn('ADMISSION SERVICES 10003', checks.SUBSUMED).e.list === 'IV', 'bestMatchIn() finds it in the Subsumed table');

console.log('== implant ceilings and the bill date');
const D = (item, price, billDate, now, qty = 1) => checks.analyse({ header: billDate ? { bill_datetime: billDate } : {}, line_items: [{ item, quantity: qty, rate: price, total: price * qty }] }, now || new Date('2026-09-25'));
ok(D('Drug eluting stent', 45000, '01/06/2025').nppa.length === 0 && D('Drug eluting stent', 45000, '01/06/2025').nppaDated === 1, 'a stent on a bill dated before 1 April 2026 is not compared with the current ceiling (it was priced under an earlier one)');
ok(D('Drug eluting stent', 45000, '15/05/2026').nppa.length === 1, 'the same stent on a bill dated 15 May 2026 (unambiguous) is compared and flagged');
ok(D('Drug eluting stent', 45000, '2026-05-10').nppa.length === 1, 'an ISO date (2026-05-10) is read');
{ const r = D('Drug eluting stent', 45000, '02/04/2026'); ok(r.nppa.length === 0 && r.nppaDated === 1, '02/04/2026 could be 2 April or 4 February, so it is treated as possibly before the change and not compared'); }
{ const r = D('Drug eluting stent', 45000, '03/05/2026'); ok(r.nppa.length === 0 && r.nppaDated === 1, '03/05/2026 could be 3 May or 5 March; one reading is before the change, so it is not compared'); }
ok(D('Drug eluting stent', 45000, null).nppa.length === 1, 'no bill date: the stent is compared as before');
ok(D('Drug eluting stent', 45000, 'sometime in May').nppa.length === 1, 'an unreadable date is ignored, not guessed');
ok(D('Knee femoral component', 90000, '10/10/2026', new Date('2027-01-01')).nppaStale === false, 'a knee bill dated inside the validity period is not "stale" just because today is later');
{ const r = D('Knee femoral component', 90000, '20/01/2027', new Date('2026-09-25')); ok(r.nppa.length === 0 && r.nppaKneeDated === 1, 'a knee bill dated after 15 Jan 2027 is not compared, even if today is earlier (R18)'); }
{ const r = D('Knee femoral component', 90000, '20/11/2026', new Date('2026-12-03')); ok(r.nppa.length === 1 && r.nppaKneeDated === 0, 'R34: a knee bill dated 20 Nov 2026 is compared again: NPPA order S.O. 6222(E) extended the ceilings to 15 Jan 2027'); }
{ const r = D('Knee femoral component', 90000, null, new Date('2027-02-01')); ok(r.nppa.length === 0 && r.nppaKneeDated === 1, 'with no bill date, today decides: after 15 Jan 2027 it is not compared (R18)'); }
{ const r = D('Knee femoral component', 90000, null, new Date('2026-12-03')); ok(r.nppa.length === 1 && r.nppaKneeDated === 0, 'R34: with no bill date, today (3 Dec 2026) is within the extension, so the knee implant is compared'); }
ok(D('Drug eluting stent', 45000, '05/05/2027', new Date('2027-05-06')).nppaStale === true, 'a stent bill from after 1 April 2027 asks the user to check for a newer notification');
ok(D('Drug eluting stent', 45000, '05/05/2026', new Date('2026-09-25')).nppaStale === false, 'a stent bill from May 2026 is not stale');
ok(checks.billDateRange({ bill_datetime: '01/06/2025 11:13' }) && checks.billDateRange({}) === null, 'the date reader reads DD/MM/YYYY with a time and returns nothing when there is no date');

// R11 — five findings from the council's correctness review, each reproduced
// against the shipped code before it was fixed.
console.log('== R11: NPPA spelling, word order and two-family names');
const ref = r => r.nppa.map(n => n.ref).join();
{ const r = NL('DRUG-ELUTING STENT', 1, 45000, 45000); ok(r.nppaCompared === 1 && r.nppa.length === 1, 'the hyphenated spelling "DRUG-ELUTING STENT" is recognised and compared (it used to report no stent on the bill)'); }
{ const r = NL('BARE-METAL STENT', 1, 15000, 15000); ok(r.nppaCompared === 1 && /Bare Metal/.test(ref(r)), '"BARE-METAL STENT" is recognised as a bare-metal stent'); }
{ const r = NL('DES/STENT', 1, 45000, 45000); ok(r.nppaCompared === 1, 'a slash between words ("DES/STENT") is read as a space too'); }
{ const r = NL('FEMORAL COMPONENT REVISION TKR', 1, 50000, 50000); ok(r.nppa.length === 0 && r.nppaGst.length === 0 && r.nppaCompared === 1, 'a revision femoral component named part-first (₹50,000) is compared with the REVISION ceiling and not flagged (it used to be flagged against the ₹38,740 general ceiling)'); }
{ const r = NL('TIBIAL COMPONENT REVISION SURGERY', 1, 28000, 28000); ok(r.nppa.length === 0 && r.nppaGst.length === 0, 'a revision tibial component named part-first (₹28,000) is not falsely flagged'); }
{ const r = NL('REVISION FEMORAL COMPONENT', 1, 70000, 70000); ok(/Knee revision — Femoral/.test(ref(r)), 'a revision femoral component above the revision ceiling plus GST is still flagged, against the revision row'); }
{ const r = NL('FEMORAL HEAD REVISION', 1, 90000, 90000); ok(r.nppaCompared === 0 && r.nppa.length === 0, 'a hip "femoral head" revision is still left alone (no knee ceiling applies)'); }
{ const r = NL('TIBIAL TRAY + INSERT, POLYETHYLENE', 1, 20000, 20000); ok(r.nppaCompared === 1 && /Tibial tray \+ insert, polyethylene/.test(ref(r)), 'NPPA\'s own "tibial tray + insert" ceiling is now reachable (its name spans two part families; it used to be skipped as a multi-part line)'); }
{ const r = NL('TIBIAL INSERT', 1, 12000, 12000); ok(r.nppaCompared === 1 && /Articulating/.test(ref(r)), 'a "tibial insert" (one part, the articulating surface) is compared, not skipped'); }
{ const r = NL('FEMORAL COMPONENT + TIBIAL COMPONENT', 1, 60000, 60000); ok(r.nppaSkipped === 1 && r.nppa.length === 0, 'a line naming two separate parts is still skipped'); }
{ const r = NL('DES stent via femoral access', 1, 45000, 45000); ok(r.nppaCompared === 1, 'a stent line mentioning one knee-family word ("femoral access") is still compared, as before'); }

console.log('== R11: charges that differ only by a reference number');
{ const r = L1([['IP - SPECIALTY - FIRST VISIT (Dr. X) 2417', 1260], ['IP - SPECIALTY - FIRST VISIT (Dr. X) 2419', 1260]]);
  ok(r.dups.length === 0 && r.similarDups.length === 1 && r.similarDups[0].n === 2, 'two lines identical apart from a trailing reference number are reported as look-alike, NOT as an exact duplicate'); }
{ const r = L1([['IP - SPECIALTY - FIRST VISIT (Dr. X) 2417', 1260], ['IP - SPECIALTY - FIRST VISIT (Dr. Y) 2419', 1260]]); ok(r.similarDups.length === 0, 'a different doctor in brackets is a different service, not a look-alike'); }
{ const r = L1([['SURGICAL BLADE NO.15', 7.1], ['SURGICAL BLADE NO.16', 7.1]]); ok(r.similarDups.length === 0, 'a size or number that is part of the item name (NO.15 / NO.16) is not treated as a reference code'); }
{ const r = L1([['CBC 10449', 430], ['CBC 10450', 500]]); ok(r.similarDups.length === 0, 'different amounts are never look-alikes'); }
{ const r = L1([['CBC 10449', 430], ['CBC 10450', 430], ['CBC 10450', -430]]); ok(r.similarDups.length === 0, 'a look-alike that was reversed by a matching credit line is netted out'); }
{ const r = L1([['IP VISIT 2417', 1260], ['IP VISIT 2417', 1260]]); ok(r.dups.length === 1 && r.similarDups.length === 0, 'an exact repeat stays an exact duplicate and is not double-reported as a look-alike'); }

console.log('== R11: GSTIN format');
ok(checks.GSTIN_RE.test('27AAAAA0000A1Z5'), 'a well-formed GSTIN passes');
ok(checks.GSTIN_RE.test('27AABCP1361MAZ5'), 'a letter entity number (13th character) is valid');
ok(!checks.GSTIN_RE.test('27AABCP1361M1QB'), 'a GSTIN without the fixed "Z" in 14th place is malformed');
ok(!checks.GSTIN_RE.test('27AABCP1361M0Z5'), 'a 0 entity number is malformed');
{ const r = checks.analyse({ header: { hospital_gstin: '27AABCP1361M1QB' }, line_items: [{ item: 'X', total: 1 }] }); ok(r.malformed.some(m => /GSTIN/i.test(m)), 'the completeness check reports that malformed GSTIN'); }
{ const cmpPath = path.join(__dirname, '..', '..', '03_code', 'completeness.js');
  if (fs.existsSync(cmpPath)) {
    const fmt = require(cmpPath).HEADER_FIELDS.find(f => f.key === 'hospital_gstin').format;
    const samples = ['27AAAAA0000A1Z5', '27AABCP1361MAZ5', '27AABCP1361M1QB', '27AABCP1361M0Z5', '27aabcp1361m1z5', '27AABCP1361M1Z', '127AABCP1361M1Z5', '27AABC1361M1Z5X'];
    const differ = samples.filter(g => fmt.test(g) !== checks.GSTIN_RE.test(g));
    ok(differ.length === 0, '03_code/completeness.js accepts and rejects exactly the same GSTINs as the app', differ.join(', '));
  } }

// R15 — places where the app told users something false (council round 2),
// each reproduced against the shipped code before it was fixed.
console.log('== R15: NPPA keywords are whole words; procedure lines are not implant prices');
{ const r = NL('CORONARY STENTING CHARGES', 1, 60000, 60000); ok(r.nppa.length === 0 && r.nppaGst.length === 0, '"CORONARY STENTING CHARGES" (a procedure) is not flagged as a stent above its ceiling'); }
{ const r = NL('PTCA WITH CORONARY STENTING', 1, 150000, 150000); ok(r.nppa.length === 0 && r.nppaGst.length === 0, '"PTCA WITH CORONARY STENTING" is not flagged as a stent'); }
{ const r = NL('PTCA WITH DES STENT', 1, 150000, 150000); ok(r.nppa.length === 0 && r.nppaSkipped === 1, 'an angioplasty line that names the stent is "not compared", never flagged at the stent ceiling'); }
{ const r = NL('TIBIAL INSERTER', 1, 15000, 15000); ok(r.nppa.length === 0 && r.nppaCompared === 0, '"TIBIAL INSERTER" (an instrument) is not read as a knee insert'); }
{ const r = NL('CORONARY STENTS', 1, 45000, 45000); ok(r.nppaCompared === 1 && r.nppa.length === 1, 'a plural ("CORONARY STENTS") still matches, as every other whole-word keyword does'); }
{ const r = NL('DRUG ELUTING STENT', 1, 45000, 45000); ok(r.nppa.length === 1, 'a real drug-eluting stent above the ceiling plus GST is still flagged'); }

console.log('== R15: no bill-total gap when some amounts could not be read');
{ const r = checks.analyse({ header: { gross_amount: 4000 }, line_items: [{ item: 'Bed', quantity: 1, total: 4500 }, { item: 'Discount', quantity: 1, total: '(500)' }] });
  ok(r.unreadable === 1 && r.recon === null && r.reconCompared === false && r.reconBlocked === true, 'a bill with an unreadable amount is "not compared" (it used to report a ₹500 gap the hospital never made)'); }
{ const r = checks.analyse({ header: { gross_amount: 4000 }, line_items: [{ item: 'Bed', quantity: 1, total: 4500 }] });
  ok(r.recon && r.recon.diff === -500 && r.reconBlocked === false, 'with every amount read, a real gap is still reported'); }

console.log('== R15: a refund worded differently is still a refund');
ok(A([['Gloves Examination', 200], ['Gloves Examination', 200], ['Gloves Examination refund', -200]]).dups.length === 0, 'two gloves charges and "Gloves Examination refund" are not reported as a repeat');
ok(A([['Gloves Examination', 200], ['Gloves Examination', 200], ['Gloves Examination', 200], ['Gloves Examination - returned', -200]]).dups[0].n === 2, 'three charges and one differently-worded return leave a repeat of 2');
ok(A([['Gloves Examination', 200], ['Gloves Examination', 200], ['Syringe refund', -200]]).dups.length === 1, 'a refund of something else does not cancel the repeat');
{ const r = L1([['CBC 10449', 300], ['CBC 10450', 300], ['CBC 10450 refund', -300]]); ok(r.similarDups.length === 0, 'a look-alike pair where one was refunded is not reported as look-alike'); }

console.log('== R15: merging pages');
{
  const src = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const m = src.match(/function mergePages\(pages\)\{[\s\S]*?\r?\n\}\r?\n/);
  const mergePages = new Function('parseAmount', m[0] + '; return mergePages;')(checks.parseAmount);
  const page = (header, rows, sub) => ({ header, line_items: rows.map(([item, total]) => ({ item, total })), printed_subtotals: sub || {} });
  const sigs = mergePages([page({ patient_signature: false, authorised_signature: false }, [['A', 1]]), page({}, [['B', 2]]), page({ patient_signature: true, authorised_signature: true }, [['C', 3]])]).header;
  ok(sigs.patient_signature === true && sigs.authorised_signature === true, 'signatures on the last page count, even when page 1 said "no signature"');
  const none = mergePages([page({ patient_signature: false }, [['A', 1]]), page({ patient_signature: null }, [['B', 2]])]).header;
  ok(none.patient_signature === false, 'no page with a signature => still "not present", never copied as present');
  const pt = mergePages([page({ gross_amount: 300 }, [['A', 100], ['B', 200]]), page({}, [['C', 500]])]);
  ok(pt.header.gross_amount === null, 'a "total" on one page that equals that page\'s own lines is a page total, not the bill\'s (not compared)');
  const real = mergePages([page({}, [['A', 100], ['B', 200]]), page({ gross_amount: 800 }, [['C', 500]])]);
  ok(real.header.gross_amount === 800, 'a total on the last page that matches every page is kept');
  const odd = mergePages([page({ gross_amount: 900 }, [['A', 100]]), page({}, [['C', 500]])]);
  ok(odd.header.gross_amount === 900, 'a total that matches neither its page nor the bill is kept (the gap is then reported)');
  const twice = mergePages([page({ gross_amount: 300 }, [['A', 100], ['B', 200]], { Room: 300 }), page({ gross_amount: 300 }, [['A', 100], ['B', 200]], { Room: 300 })]);
  ok(twice.line_items.length === 2 && twice._dupPages === 1 && twice._pageCount === 1, 'the same page photographed twice is read once (_dupPages = 1)');
  ok(checks.analyse(twice).dups.length === 0, '...so its charges are not reported as repeats');
  const two = mergePages([page({}, [['Bed', 100]]), page({}, [['Bed', 100], ['Gloves', 20]])]);
  ok(two.line_items.length === 3 && !two._dupPages, 'pages that only share some rows are both kept');
}

// R18 — council round 3: things the app stated that its sources do not support.
console.log('== R18: only IRDAI\'s own List I items are cited as List I');
for (const item of ['TPA CHARGES', 'INSURANCE PROCESSING FEE', 'MEDICO LEGAL CHARGES', 'MAINTENANCE CHARGES', 'PREPARATION CHARGES', 'BAND AID', 'HANSAPLAST', 'BED UNDER PAD', 'WEIGHT CONTROL PROGRAM', 'SPECTACLES', 'HOME VISIT CHARGES', 'DONOR SCREENING']) {
  const r = L1([[item, 100]]);
  ok(r.exact.length === 0 && r.review.length === 1, '"' + item + '" is "commonly deducted, ask your insurer", not cited as IRDAI List I', JSON.stringify(r.exact.map(x => x.matched)));
}
{ const r = L1([['SAVLON 500ML', 120]]); ok(r.exact.length === 0 && r.subsumed.length === 1 && r.subsumed[0].list === 'II', 'Savlon is a disinfectant lotion: IRDAI List II (part of the room charge), not List I'); }
ok(L1([['WASHING CHARGES', 100]]).exact[0]?.matched === 'Laundry Charges', 'washing charges are cited as the official item "Laundry Charges"');
ok(L1([['BARBER CHARGES', 100]]).exact[0]?.matched === 'Beauty Services', 'barber charges are cited as the official item "Beauty Services"');

console.log('== R18: implants the NPPA ceilings do not cover');
for (const item of ['PERIPHERAL DRUG ELUTING STENT', 'BILIARY STENT', 'DJ STENT', 'URETERIC STENT', 'RENAL STENT', 'CAROTID STENT']) {
  const r = NL(item, 1, 45000, 45000); ok(r.nppa.length === 0 && r.nppaGst.length === 0 && r.nppaCompared === 0 && r.nppaUnmatched === 1, '"' + item + '" is not compared with the CORONARY stent ceiling; it is reported as found but not compared');
}
for (const item of ['RESOLUTE ONYX STENT', 'STENT XIENCE PRIME', 'KNEE IMPLANT', 'TIBIAL TRAY']) {
  const r = NL(item, 1, 45000, 45000); ok(r.nppaUnmatched === 1 && r.nppa.length === 0, '"' + item + '" counts as an implant found but not compared (it used to read "No stent or knee-implant line found")');
}
ok(NL('DRUG ELUTING STENT', 1, 45000, 45000).nppa.length === 1 && NL('DES STENT VIA FEMORAL ACCESS', 1, 45000, 45000).nppa.length === 1, 'a coronary drug-eluting stent above the ceiling is still flagged');
ok(NL('PTCA WITH STENT', 1, 150000, 150000).nppaUnmatched === 0 && NL('BED CHARGES', 1, 100, 100).nppaUnmatched === 0, 'procedure lines and ordinary lines are not counted as unmatched implants');
{ const r = D('Knee femoral component', 50000, '10/10/2026', new Date('2027-01-01')); ok(r.nppa.length === 1 && r.nppaKneeDated === 0, 'a knee bill dated before 15 Jan 2027 is still compared, whatever today is'); }

// R21 — rows to check against the paper bill: reading checks, never findings.
console.log('== R21: reading checks');
{
  const RC = rows => checks.readingChecks(checks.analyse({ header: {}, line_items: rows.map(([item, quantity, rate, total]) => ({ item, quantity, rate, total })) }));
  let r = RC([['RL 500ML-ACULIFE INFUSION', 1, 63.27, 53.27], ['BED', 1, 4500, 4500]]);
  ok(r.rows.length === 1 && r.rows[0].kind === 'qtyrate' && r.rows[0].calc === 63.27 && r.rows[0].t === 53.27, 'a row whose quantity × rate does not give its amount is listed (the worked example\'s Rs 10 gap: 1 × 63.27 printed as 53.27)');
  r = RC([['SYRINGE', 3, 33.33, 100], ['GLOVES', 2, 80, 160]]);
  ok(r.rows.length === 0, 'rounding (3 × 33.33 = 99.99 against 100) is not flagged');
  r = RC([['A', 1, 100, 105], ['B', 2, 50, 105], ['C', 1, 200, 210], ['D', 4, 25, 105]]);
  ok(r.suppressed && r.rows.length === 0, 'when many rows are off by the same ratio (amounts that include 5% tax) the check is skipped and says so');
  r = RC([['DISCOUNT', 1, null, '(500)'], ['NURSING', 1, null, null], ['BALANCE B/F', 1, null, 4430], ['CARRIED FORWARD', 1, null, 4430]]);
  const kinds = r.rows.map(x => x.kind + ':' + x.item).join('|');
  ok(/unreadable:DISCOUNT/.test(kinds) && /noamount:NURSING/.test(kinds) && /forward:BALANCE B\/F/.test(kinds) && /forward:CARRIED FORWARD/.test(kinds), 'an unreadable amount, a row with no amount, and brought/carried-forward totals are named row by row: ' + kinds);
  ok(checks.analyse({ header: {}, line_items: [{ item: 'X', total: '(500)' }] }).unreadableRows[0] === 'X', 'analyse() records which rows had an amount it could not read');
}

if (old) {
  console.log('== matcher.js duplicate parity');
  const rows = (r) => r.map(([item, total]) => ({ item, quantity: 1, total }));
  for (const c of [[['X', 0], ['X', 0]], [['I', 100], ['I', 100]], [['I', 100], ['I', 100], ['I', -100]], [['D', -50], ['D', -50]],
    [['Gloves', 200], ['Gloves', 200], ['Gloves refund', -200]], [['Gloves', 200], ['Gloves', 200], ['Syringe refund', -200]]]) {
    ok(old.analyseBill(rows(c), null, null, oldTable).duplicates.length === A(c).dups.length, 'matcher.js and the app agree on ' + JSON.stringify(c));
  }
}

console.log('== R24: what an insurer\'s reply contains (signals the user confirms)');
{
  const R = checks.checkReply;
  const vague = R('Dear Sir, with reference to your complaint dated 01/10/2026, we regret to inform you that the deduction of Rs. 5,962/- stands valid as per policy terms and conditions. The non-payable items were deducted as per the IRDAI guidelines. Thanking you.');
  ok(vague.reasons.length === 0 && !vague.breakdown && !vague.ombudsman && /regret/.test(vague.keep), 'a vague reply ("as per policy terms and conditions") gives no specific term, no breakdown, no Ombudsman; its refusal is quoted');
  const full = R('As per Clause 4.2 and Code-Excl01 of your policy, items under List I are not payable. Break-up of deductions: Rs 300, Rs 160, Rs. 1,260, INR 850. You may approach the Insurance Ombudsman. Please submit the discharge summary.');
  ok(full.reasons.length === 1 && /Clause 4[.]2/.test(full.reasons[0]) && full.breakdown && full.amountCount === 4 && /Ombudsman/.test(full.ombudsman) && /discharge summary/.test(full.docs), 'a full reply: the clause is quoted once, a stated break-up of 4 amounts, the Ombudsman and a request for documents are found');
  const settle = R('Claim amount Rs 41,396. Approved Rs 30,476. Deducted Rs 5,962. TDS Rs 0. Paid to hospital Rs 30,476 on 02/10/2026. Hospital discount Rs 1,572.');
  ok(!settle.breakdown && settle.amountCount >= 4, 'R29: an ordinary settlement letter with several amounts is NOT taken as a line-by-line breakdown (council round 5)');
  ok(checks.rejectionReason('Member Details: Name XYZ, Employee ID 1234. Your claim is repudiated due to non-disclosure of pre-existing hypertension.') === 'ped', 'R29: a "Member Details" header does not turn a pre-existing-disease rejection into a group-policy one');
  ok(R('Your pin code 400001 is noted.').reasons.length === 0, 'a PIN code is not a policy clause');
  ok(R('Please find the break-up of the deductions attached to this mail.').breakdown, 'a reply that says it attaches a break-up counts as a breakdown to confirm');
  ok(R('We have reconsidered and an additional amount of Rs 2,000 will be paid.').pay !== null, 'a promise to pay more is quoted');
  const three = R('See Rs5,962 and Rs.300 and ₹1,260.50 here');
  ok(three.amountCount === 3 && !three.breakdown, 'amounts are read in every common form; three amounts alone are not a breakdown');
  ok(R('ok').empty && !R('This reply is long enough to be read.').empty, 'an empty or near-empty reply is reported as empty');
  ok(R('Bima Bharosa portal').ombudsman !== null && R('see cioins.co.in').ombudsman !== null, 'Bima Bharosa or the CIO website count as escalation details');
}

console.log('== R26: room rent above the policy limit (figures that depend on the policy wording)');
{
  const RR = checks.roomRentCheck, K = checks.roomKind, src = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
  const eg = JSON.parse(/const WORKED_EXAMPLE_BILL = (\{.*?\});\n/s.exec(src)[1]), a = checks.analyse(eg);
  const r = RR(a, { limit: 3000 });
  ok(r.detRate === 4500 && r.detDays === 1 && r.over && r.roomExcess === 1500 && Math.abs(r.ratio - 2 / 3) < 1e-9, 'worked example, limit Rs 3,000: the room (Rs 4,500 for 1 day) is read from the bill; Rs 1,500 above the limit; the policy covers two thirds');
  ok(r.groups.other.n === 10 && r.cut2020 === 8770 && r.groups.pharmacy.n > 0 && r.groups.diagnostic.n === 5, 'a 2020-norms cut could reach only the 10 "other" charges, at most Rs 8,770; medicines, consumables and diagnostics are kept out: ' + r.cut2020);
  const w = RR(a, { limit: 5000 });
  ok(!w.over && w.roomExcess === 0 && w.cut2020 === 0, 'a room within the limit: nothing above it, no proportionate cut');
  const nb = RR(checks.analyse({ header: {}, line_items: [] }), { limit: 4000, rate: 6000, days: 3 });
  ok(!nb.hasBill && nb.over && nb.roomExcess === 6000 && nb.cut2020 === null, 'with no bill, typed figures give the room rent above the limit (Rs 6,000) and no cut figure');
  ok(RR(checks.analyse({ header: {}, line_items: [] }), { limit: 4000, rate: 6000 }).roomExcess === null, 'without the days, the excess is not guessed');
  const kinds = ['ICU CHARGES', 'BED SHEET', 'BED CHARGES - GENERAL WARD', 'OPERATION THEATRE CHARGES', 'TIBIAL TRAY POLY', 'CT SCAN BRAIN', 'INJ CEFTRIAXONE 1GM', 'DELUXE ROOM RENT', 'IV CANNULA 20G'].map(i => K({ item: i })).join(',');
  ok(kinds === 'icu,pharmacy,room,other,implant,diagnostic,pharmacy,room,pharmacy', 'lines are grouped by their words: ICU, room (not a bed sheet), implants, diagnostics, medicines and consumables: ' + kinds);
  const li = RR(checks.analyse({ header: {}, line_items: [{ item: 'MEDICAL RECORDS CHARGES', quantity: 1, total: 300 }, { item: 'DOCTOR VISIT', quantity: 1, total: 1000 }, { item: 'SINGLE ROOM', quantity: 2, rate: 5000, total: 10000 }] }), { limit: 2500 });
  ok(li.groups.other.sum === 1000 && li.cut2020 === 500 && li.roomExcess === 5000, 'a charge already on IRDAI\'s List I is not counted again in the cut');
  const mr = RR(checks.analyse({ header: {}, line_items: [{ item: 'TWIN SHARING ROOM', quantity: 1, rate: 4000, total: 4000 }, { item: 'SINGLE ROOM', quantity: 2, rate: 6000, total: 12000 }] }), { limit: 3000 });
  ok(mr.detRate === 6000 && mr.detDays === 3 && mr.roomSum === 16000 && mr.roomExcess === 7000 && mr.rates.length === 2, 'two room rates: the highest is used for the ratio, and the excess is what was charged above the limit for each day (Rs 16,000 - 3 x Rs 3,000)');
}

console.log('== R28: a rejected claim - the suggested reason, and months of cover');
{
  const R = checks.rejectionReason, M = checks.coverMonths;
  const cases = [
    ['Your claim is repudiated due to non-disclosure of pre-existing diabetes.', 'ped'],
    ['The claim falls within the 30 days waiting period and is not payable.', 'waiting'],
    ['Treatment for this condition is excluded under Code-Excl02 and not covered.', 'excl'],
    ['The claim is closed as documents were not submitted within the time allowed.', 'docs'],
    ['There was delay in intimation of the claim beyond 48 hours.', 'docs'],
    ['Hospitalisation was not justified; the treatment could be done on an OPD basis.', 'need'],
    ['The insured is not enrolled as a member under the group policy of the employer.', 'group'],
    ['We regret we cannot consider the claim.', null],
  ];
  const got = cases.map(([t]) => R(t));
  ok(got.every((g, i) => g === cases[i][1]), 'the reason is suggested from the letter\'s words (pre-existing, waiting period, exclusion, documents, late intimation, not needed, group member), and none when it gives none: ' + got.join(','));
  ok(R('Pre-existing disease: the condition is not covered under the policy.') === 'ped', 'a more specific reason wins over a general "not covered"');
  ok(M('2020-01-15', '2025-01-15') === 60 && M('2020-01-15', '2025-01-14') === 59 && M('2021-03-31', '2026-03-30') === 59 && M('bad', '2026-01-01') === null, 'months of continuous cover count whole months (60 on the day, 59 the day before), and a bad date gives none');
}

{
  console.log('== R32: text pasted by the user, read with no model');
  const { parseBillText, parseCuts, groupCuts, cutGroup } = checks;
  const { scoreBill } = require('./bill_score.js');
  // Every synthetic bill, written out as plain lines (date, item, qty, rate, amount;
  // section headings; "Total for" lines; the gross), reads back exactly.
  const corpus = path.join(__dirname, '..', '..', '05_synthetic_corpus', 'truth');
  let right = 0, all = 0, invented = 0, grossOk = 0, subsOk = 0, bills = 0;
  for (const f of fs.readdirSync(corpus).filter(f => /^SYN-\d+\.json$/.test(f))) {
    const t = JSON.parse(fs.readFileSync(path.join(corpus, f), 'utf8')); const L = []; let sec = null;
    for (const l of t.line_items) {
      if (l.section !== sec) { if (sec) L.push('Total for ' + sec + '    ' + t.printed_subtotals[sec].toLocaleString('en-IN', { minimumFractionDigits: 2 })); sec = l.section; L.push(sec); }
      L.push('05/08/2026    ' + l.item + '    ' + l.quantity + '    ' + l.rate.toFixed(2) + '    ' + l.total.toLocaleString('en-IN', { minimumFractionDigits: 2 }));
    }
    L.push('Total for ' + sec + '    ' + t.printed_subtotals[sec].toFixed(2), 'Gross Amount    ' + t.header.gross_amount.toLocaleString('en-IN', { minimumFractionDigits: 2 }), 'NET PAYABLE    ' + t.header.net_payable.toFixed(2));
    const d = parseBillText(L.join('\n')), sc = scoreBill(t, d);
    right += sc.correct; all += sc.truth_lines; invented += sc.hallucinations; bills++;
    if (Math.abs(d.header.gross_amount - t.header.gross_amount) < 0.01) grossOk++;
    if (Object.keys(d.printed_subtotals).length === Object.keys(t.printed_subtotals).length) subsOk++;
  }
  ok(right === all && invented === 0, `all ${bills} synthetic bills pasted as text read back line for line: ${right}/${all} lines, ${invented} invented (amounts with Indian commas, dates, credit lines)`);
  ok(grossOk === bills && subsOk === bills, 'the gross amount and every "Total for" subtotal are read as totals, not as charges');
  const b = parseBillText('ROOM 101 3500\nCBC 10449 430 430\nGLOVES EXAMINATION 20 160\nNS 100ML 2 22.03 44.06\nAdvance paid 10000');
  ok(b.line_items.map(x => `${x.item}|${x.quantity}|${x.rate}|${x.total}`).join(' ; ') === 'ROOM 101|1|3500|3500 ; CBC 10449|1|430|430 ; GLOVES EXAMINATION|20|8|160 ; NS 100ML|2|22.03|44.06', 'a number that does not fit the arithmetic stays in the name ("ROOM 101", "CBC 10449"); quantity and rate only when they multiply out; an advance is not a charge');
  ok(parseBillText('Patient Name: A\nBill date 05/08/2026').line_items.length === 0, 'header lines with no amount are not charges');

  const table = 'Sl No\tParticulars\tClaimed Amt\tDeducted Amt\tApproved Amt\tRemarks\n1\tRoom Rent\t24,000.00\t6,000.00\t18,000.00\tRoom rent capped at 1% of SI\n2\tGloves\t160.00\t160.00\t0.00\tNon payable item\n3\tSurgeon Fees\t1,12,230.00\t30,000.00\t82,230.00\tReasonable and customary charges\n4\tPharmacy\t9,000\t1,350\t7,650\tExcl 02 - non medical items\n5\tConsultation\t3,600\t0\t3,600\t\n\tTotal\t1,45,390.00\t37,510.00\t1,07,880.00';
  const p = parseCuts(table);
  ok(p.rows.map(r => r.desc + '=' + r.amount).join(', ') === 'Room Rent=6000, Gloves=160, Surgeon Fees=30000, Pharmacy=1350' && p.total === 37510 && p.rows.every(r => !r.guess), 'a TPA table with a header row: the "Deducted" column is the cut, serial numbers are dropped, a line with nothing cut is left out, and the "Total" line is the printed total');
  ok(p.rows[0].reason === 'Room rent capped at 1% of SI' && p.rows[3].reason === 'Excl 02 - non medical items', 'the remarks column is kept as the reason given');
  const g = groupCuts(p.rows);
  ok(g.groups.room.length === 1 && g.groups.rc.length === 1 && g.groups.nonpay.length === 1 && g.groups.other.length === 1 && g.sum === 37510, 'each cut is grouped by its reason: room-rent cap, reasonable and customary, non-payable, other');
  ok(g.noClause === 3 && g.groups.other[0].clause === true, '"Excl 02" counts as a named clause; the three others name none');
  const flat = parseCuts('Deductions:\nGloves Rs 160 non-payable\nAdmission kit 450\nexcess charges as per hospital tariff\nTotal deduction 610');
  ok(flat.rows.length === 2 && flat.rows[1].reason === 'excess charges as per hospital tariff' && flat.total === 610, 'text flattened to single spaces still reads; a reason on the next line joins its row');
  const noHead = parseCuts('Surgery 1,12,230 30,000 82,230 benchmark rates\nImplant 50,000 45,000 5,000');
  ok(noHead.rows[0].amount === 30000 && noHead.rows[0].guess && noHead.rows[1].amount === 45000 && noHead.rows[1].guess, 'with no header, three amounts cannot be told apart by arithmetic (claimed - deducted = approved means claimed - approved = deducted): the middle one is taken and marked "check this amount"');
  const two = parseCuts('Dressing 900 300 not justified');
  ok(two.rows[0].guess === true, 'two amounts that the arithmetic cannot place are marked "check this amount"');
  ok(cutGroup({ desc: 'Cataract surgery', amount: 5000, reason: 'Sub-limit applied' }) === 'copay' && cutGroup({ desc: 'Misc', amount: 500, reason: '10% co-payment' }) === 'copay' && cutGroup({ desc: 'Nursing', amount: 900, reason: 'proportionate deduction' }) === 'room' && cutGroup({ desc: 'GLOVES EXAMINATION', amount: 160, reason: '' }) === 'list1' && cutGroup({ desc: 'Admission Kit', amount: 450, reason: '' }) === 'lists24', 'sub-limit and co-pay, proportionate, a List I item and a Lists II-IV item each land in their own group (the item lists are the app\'s own matcher)');
  ok(parseCuts('Thank you for your claim. Please find enclosed.').rows.length === 0, 'text with no amounts gives no rows');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
