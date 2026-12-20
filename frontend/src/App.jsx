import { useState, useEffect, useLayoutEffect, useRef, useCallback, useMemo } from 'react';
import { motion, AnimatePresence } from 'framer-motion';
import { createPortal } from 'react-dom';

/* ============================================================
   PARSING
   ============================================================ */
const OP_SYMBOLS = { '+': '+', '-': '−', '*': '×', '/': '÷', '%': '%' };
const isNumericTok = (t) => /^\d+\.?\d*$/.test(t);

// Chat/web/Word se copy-paste karne par aksar invisible characters (zero-width space, BOM, nbsp) saath aa jaate
// hain. Python inhe samajh nahi paata, isliye indentation ke andar aa gaye toh poori line "syntax error" ban jaati
// hai (frontend lint bhi aur backend bhi). Editor mein har change par yeh saaf kar dete hain.
const sanitizeEditorText = (s) => s
  .replace(/[\u200B-\u200D\u2060\uFEFF]/g, '')
  .replace(/[\u00A0\u1680\u2000-\u200A\u202F\u205F\u3000]/g, ' ');

// 'def foo(a, b=1, *args, **kwargs):' se sirf PARAM NAMES nikaalta hai (defaults/prefixes
// strip karke) — hazard-linter ke liye kaafi hai (ki yeh naam is function ke andar "declared" hain)
function parseFuncParams(rawParams) {
  const trimmed = rawParams.trim();
  if (!trimmed) return [];
  const parts = [];
  let depth = 0, current = '';
  for (const ch of trimmed) {
    if ('([{'.includes(ch)) depth++;
    else if (')]}'.includes(ch)) depth--;
    if (ch === ',' && depth === 0) { parts.push(current); current = ''; }
    else current += ch;
  }
  if (current.trim()) parts.push(current);
  return parts.map((p) => p.trim().replace(/^\*{1,2}/, '').split('=')[0].trim()).filter(Boolean);
}

// Python '#' comment ko line se hata deta hai — lekin string literal ke andar wale '#'
// ko nahi chhedta (jaise print("#1")). Pure comment line -> '' ban jaati hai (blank jaisi).
function stripPyComment(raw) {
  let quote = null;
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i];
    if (quote) {
      if (ch === '\\') i++;
      else if (ch === quote) quote = null;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#') return raw.slice(0, i);
  }
  return raw;
}

function parseLine(raw) {
  const line = stripPyComment(raw || '').trim();
  if (line === '') return { type: 'empty' };
  if (/^print\(.*\)$/.test(line)) return { type: 'print', expr: line.slice(6, -1).trim() };
  // if/elif/else headers — backend (trace_engine.py) already evaluates condition_result,
  // yahan sirf line ka TEXT parse karte hain (fallback condition string ke liye) taaki
  // frontend ko dobara eval() karne ki zaroorat na pade — asli result execution_log se aata hai
  if (/^if\s+.+:$/.test(line)) return { type: 'condition', kind: 'if', condition: line.slice(3, -1).trim() };
  if (/^elif\s+.+:$/.test(line)) return { type: 'condition', kind: 'elif', condition: line.slice(5, -1).trim() };
  if (line === 'else:') return { type: 'condition', kind: 'else', condition: null };
  // switch/case (Python 3.10 match/case) — reuses the 'condition' type so the existing gating/scope/
  // hold-until-dedent logic applies unchanged. Which case actually matched comes from the backend
  // trace (see resolveSwitchFromTrace); here we only parse the line text.
  if (/^match\s+.+:$/.test(line)) return { type: 'condition', kind: 'match', condition: line.slice(6, -1).trim() };
  if (/^case\s+.+:$/.test(line)) return { type: 'condition', kind: 'case', condition: null, pattern: line.slice(5, -1).trim() };
  // for/while loop headers — backend already iteration-count aur (while ke liye) condition_result
  // bhej deta hai execution_log mein, yahan sirf fallback text-parse ke liye hai
  {
    const forMatch = line.match(/^for\s+(\w+)\s+in\s+(.+):$/);
    if (forMatch) return { type: 'loop', kind: 'for', loopVar: forMatch[1], iterable: forMatch[2].trim() };
  }
  if (/^while\s+.+:$/.test(line)) return { type: 'loop', kind: 'while', condition: line.slice(6, -1).trim() };
  // function def/return — backend (trace_engine.py) already bhejta hai scope/call_depth/
  // call_event/function_name/parameters/arguments/return_value execution_log ke har entry
  // mein; yahan sirf line ka TEXT parse karte hain taaki editor-side hazard-lint aur
  // (future) call-stack visualization dono ke liye ek consistent static shape mile
  {
    const defMatch = line.match(/^def\s+(\w+)\s*\((.*)\)\s*:$/);
    if (defMatch) return { type: 'funcdef', name: defMatch[1], params: parseFuncParams(defMatch[2]), rawParams: defMatch[2].trim() };
  }
  if (/^return\b/.test(line)) {
    const expr = line.slice(6).trim();
    return { type: 'return', expr: expr || null };
  }
  // augmented assignment: x += 1, x -= 2, x *= 3, x /= 4, x %= 5.
  // `x op= rhs` ko `x = x op (rhs)` ki tarah treat karte hain taaki existing operation/compound
  // animation hi reuse ho. `aug: true` flag extractIdents ko batata hai ki LHS `x` bhi "use" hai.
  {
    const aug = line.match(/^([A-Za-z_]\w*)\s*([+\-*/%])=(?!=)\s*(.+)$/);
    if (aug) {
      const [, name, operator, rhsRaw] = aug;
      const rhs = rhsRaw.trim();
      const operand = /^([A-Za-z_]\w*|\d+\.?\d*)$/;
      if (operand.test(rhs)) return { type: 'operation', name, opA: name, operator, opB: rhs, aug: true };
      const ast = parseExprAst(`${name} ${operator} (${rhs})`);
      if (ast && ast.type === 'bin') return { type: 'compound', name, ast, aug: true };
      return { type: 'declare', name, expr: `${name} ${operator} (${rhs})`, aug: true };
    }
  }
  // plain assignment: pehla '=' jo '==', '<=', '>=', '!=' ka hissa NAHI hai. (Pehle poori line mein kahin
  // bhi '==' hone par assignment skip ho jaata tha — `ok = x == 3` aur `y = 5 if a == b else 0` 'unknown' ban jaate the.)
  const asg = line.match(/^([A-Za-z_]\w*)\s*=(?!=)\s*(.*)$/);
  if (asg) {
    const name = asg[1];
    const rhs = asg[2].trim();
    const m = rhs.match(/^([A-Za-z_]\w*|\d+\.?\d*)\s*([+\-*/%])\s*([A-Za-z_]\w*|\d+\.?\d*)$/);
    if (m && /^[A-Za-z_]\w*$/.test(name)) return { type: 'operation', name, opA: m[1], operator: m[2], opB: m[3] };
    if (/^[A-Za-z_]\w*$/.test(name)) {
      // simple single-op regex match nahi hua (jaise parentheses ki wajah se) —
      // pura expression AST se parse karo taaki compound (nested) animation chal sake
      const ast = parseExprAst(rhs);
      if (ast && ast.type === 'bin') return { type: 'compound', name, ast };
      return { type: 'declare', name, expr: rhs };
    }
  }
  // `global counter` / `nonlocal total` — sirf scope declaration hai (koi value/animation nahi, backend bhi iski
  // alag line-entry nahi deta). Pehle yeh 'unknown' ban jaata tha aur gutter mein galat "Syntax Error" dikhta tha.
  {
    const sc = line.match(/^(global|nonlocal)\s+([A-Za-z_]\w*(?:\s*,\s*[A-Za-z_]\w*)*)$/);
    if (sc) return { type: 'scope_decl', kind: sc[1], names: sc[2].split(',').map((n) => n.trim()) };
  }
  // bare function-call statement, jaise "log(x)" — koi assignment nahi, sirf call
  // (return value discard ho jaata hai, jaisa Python mein normal hai)
  {
    const callMatch = line.match(/^([A-Za-z_]\w*)\s*\((.*)\)$/);
    if (callMatch && callMatch[1] !== 'print') return { type: 'call_stmt', name: callMatch[1], argsText: callMatch[2].trim() };
  }
  return { type: 'unknown' };
}

// Function ka poora static code-range: `def name(...)` line + uski body ki aakhri (non-blank) line.
// Call Stack snapshot select hone par editor mein function-definition ka complete context dikhane ke liye.
// Indentation se body ka end nikalta hai (def se zyada indent = body; blank lines beech mein allowed).
function findFuncRange(srcLines, name) {
  if (!name) return null;
  const defRe = new RegExp('^\\s*def\\s+' + name + '\\s*\\(');  // function names \w+ hote hain, escaping ki zaroorat nahi
  const d = srcLines.findIndex((l) => defRe.test(l));
  if (d < 0) return null;
  const indentOf = (l) => (l.match(/^\s*/) || [''])[0].length;
  const defIndent = indentOf(srcLines[d]);
  let end = d;
  for (let i = d + 1; i < srcLines.length; i++) {
    if (srcLines[i].trim() === '') continue;
    if (indentOf(srcLines[i]) <= defIndent) break;
    end = i;
  }
  return { defLine: d + 1, endLine: end + 1 };
}

/* ============================================================
   SWITCH / CASE (Python match/case) — visualised through the existing if/elif/else diamond.
   Cases are discovered from the source; the MATCHED case comes from the backend trace
   (first executed body line that belongs to a case block). No frontend evaluation.
   ============================================================ */
// 'match x:' line ke neeche ke saare direct 'case ...:' lines + match block ki aakhri line
function getSwitchCases(srcLines, matchLine) {
  const indentOf = (l) => ((l.match(/^[ \t]*/) || [''])[0]).replace(/\t/g, '    ').length;
  const mIndent = indentOf(srcLines[matchLine - 1] || '');
  const cases = [];
  let caseIndent = null;
  let endLine = matchLine;
  let lastCase = null;
  for (let i = matchLine; i < srcLines.length; i++) {
    const t = stripPyComment(srcLines[i] || '').trim();
    if (t === '') continue;
    const ind = indentOf(srcLines[i]);
    if (ind <= mIndent) break;
    endLine = i + 1;
    if (caseIndent == null) caseIndent = ind;
    if (ind === caseIndent) {
      const m = t.match(/^case\s+(.+):$/);
      if (m) {
        const label = m[1].trim();
        // default = wildcard '_' ya bina guard ka bare capture name (irrefutable pattern)
        const isDefault = /^[A-Za-z_]\w*$/.test(label) && !['True', 'False', 'None'].includes(label);
        lastCase = { line: i + 1, label, isDefault, body: '', more: false };
        cases.push(lastCase);
      }
    } else if (lastCase && ind > caseIndent) {
      // case ki body ki pehli line = row mein dikhne wala snippet (jaise print("One")); baaki lines '…' se darshaate hain
      if (!lastCase.body) lastCase.body = t; else lastCase.more = true;
    }
  }
  return { cases, endLine };
}

// Backend execution_log se matched case nikaalta hai: match header ke baad pehli executed line
// jo kisi case ki BODY mein ho. Case lines (agar trace mein hon) sirf "tested" hain, matched nahi.
// Koi body run nahi hui => matchedLine null (no case matched, default bhi nahi).
function resolveSwitchFromTrace(srcLines, log, pos) {
  const header = pos >= 0 ? log[pos] : null;
  if (!header) return { cases: [], matchedLine: null };
  const { cases, endLine } = getSwitchCases(srcLines, header.line);
  let matchedLine = null;
  for (let k = pos + 1; k < log.length; k++) {
    const e = log[k];
    if (e.__inv !== header.__inv) continue;            // called function ki lines — alag invocation
    if (e.line <= header.line || e.line > endLine) break; // match block se bahar / loop ka next lap
    let owner = -1;
    for (let c = cases.length - 1; c >= 0; c--) if (e.line >= cases[c].line) { owner = c; break; }
    if (owner >= 0 && e.line > cases[owner].line) { matchedLine = cases[owner].line; break; }
  }
  return { cases, matchedLine };
}

// 'case (x, y):' / 'case Point(x=a) as p:' jaise patterns mein bind hone wale naam (lint ke liye —
// warna baad mein body mein use hone par 'undefined variable' hazard dikhta)
function caseCaptureNames(pattern) {
  const noGuard = pattern.split(/\s+if\s+/)[0].replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g, '');
  const names = [];
  const re = /(^|[^.\w])([A-Za-z_]\w*)(?!\w)(?!\s*[.(=])/g;
  let m;
  while ((m = re.exec(noGuard))) {
    if (!['_', 'True', 'False', 'None', 'as', 'or'].includes(m[2])) names.push(m[2]);
  }
  return names;
}

// 'match x:' pill mein dikhne wala text: simple variable ho toh uski runtime value bhi ("x = 2"), warna expression
function switchSubjectLabel(expr, vars) {
  const e = String(expr ?? '').trim();
  if (/^[A-Za-z_]\w*$/.test(e) && vars && Object.prototype.hasOwnProperty.call(vars, e) && vars[e] != null) return `${dispName(e)} = ${vars[e]}`;
  return e.split(SC_SEP).length > 1 ? e.replace(/([A-Za-z_]\w*?)__sc__\w+/g, '$1') : e;
}

/* ------------------------------------------------------------
   SWITCH FLOW — match/case ka animation (reference video jaisa):
   "switch (x = 2)" pill  ->  dot pill se spine ke upar  ->  har case row par ek-ek karke:
   blue CHECKING -> red NO MATCH (dot agle case par) ... -> green MATCHED (pulse) -> sab neutral.
   Timeline ek pure function hai (buildSwitchTimeline) — auto-play aur manual step dono wahi events schedule karte hain.
   ------------------------------------------------------------ */
const SW_PILL_MS = 430;     // pill spawn + code-line connector arrival (COND_ELIF_EVAL_MS ke barabar)
const SW_HOP_MS = 220;      // dot: pill -> spine ka upar (elbow)
const SW_TRAVEL_MS = 260;   // dot: ek row tak travel (CSS transition .24s se thoda zyada)
const SW_CHECK_MS = 380;    // blue "CHECKING"
const SW_NOMATCH_MS = 340;  // red "NO MATCH"
const SW_MATCH_MS = 750;    // green "MATCHED" hold
const SW_TAIL_MS = 450;     // sab neutral hokar thodi der dikhna
const SW_MAX_ROWS = 8;
const SW_W = 256, SW_PILL_H = 30, SW_ELBOW_Y = 37, SW_TOP = 44, SW_ROW_H = 36, SW_GAP = 7, SW_SPINE_X = 10, SW_ROW_X = 24; // CSS .ov-sw-row (height/left) ke saath sync
const swRowCenter = (i) => SW_TOP + i * (SW_ROW_H + SW_GAP) + SW_ROW_H / 2;

// bahut saare cases ho toh matched + default hamesha dikhte hain, baaki pehle wale; chhupe hue "+N more" mein
function pickSwitchRows(cases, matchedLine) {
  const all = cases || [];
  if (all.length <= SW_MAX_ROWS) return { rows: all, hidden: 0 };
  const keep = new Set();
  all.forEach((c, i) => { if (c.line === matchedLine || c.isDefault) keep.add(i); });
  for (let i = 0; i < all.length && keep.size < SW_MAX_ROWS; i++) keep.add(i);
  const rows = all.filter((_, i) => keep.has(i));
  return { rows, hidden: all.length - rows.length };
}

// rows (visible cases, source order) + matchedLine -> { events:[{at, sw, resolved?}], totalMs }
// sw = { pos: 'pill' | 'elbow' | rowIndex, active: rowIndex | null, status: 'spawn'|'moving'|'checking'|'nomatch'|'matched'|'done' }
function buildSwitchTimeline(rows, matchedLine) {
  const events = [{ at: 0, sw: { pos: 'pill', active: null, status: 'spawn' } }];
  const matchedIdx = rows.findIndex((r) => r.line === matchedLine);
  const last = matchedIdx >= 0 ? matchedIdx : rows.length - 1; // match ke baad ke cases test hi nahi hote
  let t = SW_PILL_MS;
  events.push({ at: t, sw: { pos: 'elbow', active: null, status: 'moving' } });
  t += SW_HOP_MS;
  for (let i = 0; i <= last; i++) {
    events.push({ at: t, sw: { pos: i, active: null, status: 'moving' } });
    t += SW_TRAVEL_MS;
    events.push({ at: t, sw: { pos: i, active: i, status: 'checking' } });
    t += SW_CHECK_MS;
    if (i === matchedIdx) {
      events.push({ at: t, sw: { pos: i, active: i, status: 'matched' } });
      t += SW_MATCH_MS;
    } else {
      events.push({ at: t, sw: { pos: i, active: i, status: 'nomatch' } });
      t += SW_NOMATCH_MS;
    }
  }
  events.push({ at: t, sw: { pos: last >= 0 ? last : 'elbow', active: null, status: 'done' }, resolved: true });
  t += SW_TAIL_MS;
  return { events, totalMs: t };
}

function SwitchFlow({ cond, pillRef }) {
  const sw = cond.sw || null;
  const { rows, hidden } = pickSwitchRows(cond.cases, cond.matchedLine);
  const n = rows.length;
  const noMatch = cond.matchedLine == null && (cond.resolved || sw?.status === 'done') && (cond.cases || []).length > 0;
  const extra = (hidden > 0 || noMatch) ? 30 : 0;
  const H = SW_TOP + Math.max(0, n * (SW_ROW_H + SW_GAP) - (n ? SW_GAP : 0)) + extra;
  const finished = sw ? sw.status === 'done' : !!cond.resolved;
  // pill diamond ki tarah: pink (deciding) -> green (case mila) / red (koi case nahi mila)
  const pillState = (sw?.status === 'matched' || (finished && cond.matchedLine != null)) ? 'true'
    : (finished && (cond.cases || []).length > 0 ? 'false' : '');

  let dx = SW_W / 2, dy = SW_PILL_H;
  if (sw && sw.pos === 'elbow') { dx = SW_SPINE_X; dy = SW_ELBOW_Y; }
  else if (sw && typeof sw.pos === 'number') { dx = SW_SPINE_X; dy = swRowCenter(sw.pos); }
  const dotCls = 'ov-sw-dot'
    + (sw?.status === 'nomatch' ? ' red' : '')
    + (sw?.status === 'matched' ? ' green' : '')
    + (!sw || sw.status === 'done' ? ' hide' : '');

  return (
    <div className="ov-sw" style={{ height: H }}>
      <svg className="ov-sw-lines" width={SW_W} height={H} viewBox={`0 0 ${SW_W} ${H}`}>
        <path d={`M${SW_W / 2} ${SW_PILL_H} V${SW_ELBOW_Y} H${SW_SPINE_X} V${n ? swRowCenter(n - 1) : SW_ELBOW_Y}`} />
        {rows.map((r, i) => <path key={r.line} d={`M${SW_SPINE_X} ${swRowCenter(i)} H${SW_ROW_X}`} />)}
      </svg>
      <div ref={pillRef} data-connector-target="condition" className={'ov-sw-pill' + (pillState ? ' ' + pillState : '')}>
        <span className="ov-sw-kind">match</span>
        <span className="ov-sw-subj">{cond.subjectLabel || cond.text}</span>
      </div>
      {rows.map((r, i) => {
        const st = sw && sw.active === i ? sw.status : null;
        const isFinal = finished && r.line === cond.matchedLine;
        const badge = st === 'checking' ? 'CHECKING' : st === 'nomatch' ? 'NO MATCH' : st === 'matched' ? 'MATCHED' : null;
        return (
          <div key={r.line} title={'case ' + r.label}
            className={'ov-sw-row' + (st && badge ? ' ' + st : '') + (isFinal && !badge ? ' final' : '')}
            style={{ top: SW_TOP + i * (SW_ROW_H + SW_GAP) }}>
            <span className="ov-sw-k">{r.isDefault && r.label === '_' ? 'default:' : 'case ' + r.label + ':'}</span>
            <span className="ov-sw-b">{r.body ? r.body + (r.more ? ' …' : '') : ''}</span>
            {badge && <span className="ov-sw-badge">{badge}</span>}
          </div>
        );
      })}
      <div className={dotCls} style={{ left: dx, top: dy }} />
      {(hidden > 0 || noMatch) && (
        <div className="ov-sw-tags" style={{ top: SW_TOP + n * (SW_ROW_H + SW_GAP) - SW_GAP + 6 }}>
          {hidden > 0 && <div className="ov-branch-tag">+{hidden} more</div>}
          {noMatch && <div className="ov-branch-tag false taken">no case matched</div>}
        </div>
      )}
    </div>
  );
}

/* ============================================================
   HAZARD LINTER — per-line static checks (car dashboard style).
   Ab symbol ki jagah ek common glowing dot use hota hai (gutter
   mein), sirf color se type differentiate hota hai. Sirf 2
   cheezein check karte hain: (1) line parse hi nahi hui (syntax),
   (2) RHS mein koi variable use hua jo abhi tak declare nahi
   hua (undef). Runtime errors backend ke executionLog se aate
   hain (existing). `critical: true` waale type pulse karte hain.
   ============================================================ */
// hazard indicator system — 4 levels (shield=low, triangle=med, target=high, lightning=critical),
// sage (#9FE2BF) for low/med/high, terracotta (#D35400) for critical — per reference design.
// project ke 3 lint-error types inhi levels pe map hote hain: undef -> med, syntax -> high, runtime -> critical
const HAZARD_TYPES = {
  syntax: { label: 'Syntax Error', level: 'high', color: '#9FE2BF', critical: false },
  undef: { label: 'Undefined Variable', level: 'med', color: '#9FE2BF', critical: false },
  runtime: { label: 'Runtime Error', level: 'critical', color: '#D35400', critical: true },
};

// reference icon set ke shapes "as is" match kiye: half-filled shield (low), solid triangle
// with dark cut-in exclamation (med), crosshair/reticle target with center dot (high), solid
// bolt (critical). Dark accents #0c1116 use kiya hai jo panel ka hi background color hai, taaki
// exclamation/divider background ke saath seamlessly "cut-in" dikhe jaisa reference mein hai.
const HAZARD_BG = '#0c1116';
const HAZARD_POPUP_W = 208; // px — CSS .ov-hazard-popup width ke saath match rehna chahiye
function HazardIcon({ type }) {
  const level = HAZARD_TYPES[type].level;
  const shieldPath = 'M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z';
  if (level === 'low') return (
    <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round">
      <defs><clipPath id="hzShieldHalfClip"><rect x="0" y="0" width="12" height="24" /></clipPath></defs>
      <path d={shieldPath} fill="currentColor" stroke="none" clipPath="url(#hzShieldHalfClip)" />
      <path d={shieldPath} />
      <line x1="12" y1="3.2" x2="12" y2="21.2" />
    </svg>
  );
  if (level === 'med') return (
    <svg width={14} height={14} viewBox="0 0 24 24">
      <path fill="currentColor" d="m21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3Z" />
      <line x1="12" y1="9" x2="12" y2="13.2" stroke={HAZARD_BG} strokeWidth={2} strokeLinecap="round" />
      <circle cx="12" cy="16.4" r="1.15" fill={HAZARD_BG} />
    </svg>
  );
  if (level === 'high') return (
    <svg width={14} height={14} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round">
      <circle cx="12" cy="12" r="6.5" />
      <circle cx="12" cy="12" r="1.4" fill="currentColor" stroke="none" />
      <line x1="12" y1="3.5" x2="12" y2="7.5" />
      <line x1="12" y1="16.5" x2="12" y2="20.5" />
      <line x1="3.5" y1="12" x2="7.5" y2="12" />
      <line x1="16.5" y1="12" x2="20.5" y2="12" />
    </svg>
  );
  return (
    <svg width={14} height={14} viewBox="0 0 24 24">
      <polygon fill="currentColor" points="13 2 3 14 12 14 11 22 21 10 12 10 13 2" />
    </svg>
  );
}
const PY_KEYWORDS = new Set(['print', 'if', 'elif', 'else', 'for', 'in', 'while', 'True', 'False', 'None', 'and', 'or', 'not', 'range', 'def', 'return']);
// keyword-argument ke naam (jaise describe(name="Ada", age=36) ya print(x, sep="-") mein `name`/`age`/`sep`)
// call ka hissa hain, variable ka \"use\" nahi — inhe ident-scan se pehle hata dete hain. `==` ko nahi chhedta.
const KWARG_NAME_RE = /(^|[,(])\s*[A-Za-z_]\w*\s*=(?!=)/g;

function extractIdents(raw, parsed) {
  let text;
  if (parsed.type === 'declare' || parsed.type === 'operation' || parsed.type === 'compound') {
    text = raw.slice(raw.indexOf('=') + 1);
    if (parsed.aug) text = parsed.name + ' ' + text; // x += 1 -> `x` pehle se defined hona chahiye
  }
  else if (parsed.type === 'print') text = parsed.expr;
  else if (parsed.type === 'condition') text = parsed.condition || '';
  else if (parsed.type === 'loop') text = parsed.kind === 'for' ? parsed.iterable : parsed.condition;
  else if (parsed.type === 'return') text = parsed.expr || '';
  else if (parsed.type === 'funcdef') return []; // params/name declarations hain, "uses" nahi
  else if (parsed.type === 'call_stmt') {
    const found = (parsed.argsText || '')
      .replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g, '')
      .replace(KWARG_NAME_RE, '$1')
      .match(/\b[A-Za-z_]\w*\b/g) || [];
    // function ka naam khud bhi ek "use" hai — agar woh kabhi define hi nahi hua toh
    // undef-hazard dikhna chahiye, jaise kisi normal variable ke liye dikhta hai
    return [...new Set([parsed.name, ...found].filter((m) => !PY_KEYWORDS.has(m)))];
  }
  else return [];
  const found = text
    .replace(/'(?:[^'\\]|\\.)*'|"(?:[^"\\]|\\.)*"/g, '') // string literals ke andar ke words ko identifier mat samjho
    .replace(KWARG_NAME_RE, '$1') // f(a=1) / print(x, sep="-") jaise kwarg naam bhi identifier nahi
    .match(/\b[A-Za-z_]\w*\b/g) || [];
  return [...new Set(found.filter((m) => !PY_KEYWORDS.has(m)))];
}

// poore code ko top-se-bottom scan karke, har line ke liye uske errors nikaalta hai
// (declared vars ek running set mein carry hote hain, order matters isliye)
function getIndent(raw) {
  const m = raw.match(/^[ \t]*/);
  return m ? m[0].replace(/\t/g, '    ').length : 0;
}

// PEHLE: ek hi global "declared" Set tha — matlab function ke parameters bhi module-level
// vars ke saath ek hi namespace mein mix ho jaate, aur function ke andar use hone waala
// koi bhi outer-scope var hamesha "declared" maan liya jaata (galat nahi tha waise, lekin
// function ka apna param scope bilkul track nahi hota tha, isliye param-only names bahar
// "undefined" dikhte). Ab ek asli SCOPE STACK hai: index 0 = module-level, aur har function
// def ke liye ek naya level (uske parameters se seeded) push hota hai jab tak indentation
// wapas us def line ke barabar/kam na aa jaaye.
function lintAllLines(lines, executionLog) {
  const map = {};
  const errByLine = {};
  executionLog.forEach((e) => { if (e.error) (errByLine[e.line] || (errByLine[e.line] = [])).push(e.error); });

  const declaredStack = [new Set()];   // [0] = module scope, baaki active function scopes (nested bhi)
  const funcIndentStack = [];          // parallel — us function-scope ki def-line ka indent

  lines.forEach((raw, idx) => {
    const lineNo = idx + 1;
    const line = stripPyComment(raw).trim();
    const errs = [];
    if (line !== '') {
      const indent = getIndent(raw);
      // dedent — is line ka indent jitne bhi active function-scopes ke def-indent
      // se kam-ya-barabar hai, woh sab scopes ab "bahar" aa chuke hain
      while (funcIndentStack.length && indent <= funcIndentStack[funcIndentStack.length - 1]) {
        funcIndentStack.pop();
        declaredStack.pop();
      }
      const parsed = parseLine(raw);
      if (parsed.type === 'unknown') {
        errs.push({ type: 'syntax', msg: 'This line could not be understood. Check it for typing mistakes.' });
      } else if (parsed.type !== 'funcdef') {
        // closures ki tarah — ek inner scope apne saare enclosing scopes ke naam bhi dekh sakta hai
        extractIdents(stripPyComment(raw), parsed).forEach((name) => {
          const visible = declaredStack.some((s) => s.has(name));
          if (!visible) errs.push({ type: 'undef', msg: `'${name}' is used here, but it has no value yet. Give it a value on an earlier line first.` });
        });
      }
      if (parsed.type === 'funcdef') {
        // function ka naam ENCLOSING scope mein declare hota hai (bahar se call karne ke
        // liye, aur khud recursively bhi), phir uski apni body ke liye naya scope push —
        // jisme uske parameters pehle se hi "declared" hain
        declaredStack[declaredStack.length - 1].add(parsed.name);
        declaredStack.push(new Set(parsed.params));
        funcIndentStack.push(indent);
      } else {
        const declName = parsed.name || (parsed.type === 'loop' && parsed.kind === 'for' ? parsed.loopVar : null);
        if (declName) declaredStack[declaredStack.length - 1].add(declName);
        if (parsed.type === 'scope_decl' && parsed.kind === 'global') parsed.names.forEach((n) => declaredStack[0].add(n));
        if (parsed.type === 'condition' && parsed.kind === 'case') {
          caseCaptureNames(parsed.pattern || '').forEach((n) => declaredStack[declaredStack.length - 1].add(n));
        }
      }
    }
    if (errByLine[lineNo]) errByLine[lineNo].forEach((msg) => errs.push({ type: 'runtime', msg }));
    if (errs.length) map[lineNo] = errs;
  });
  return map;
}

function groupHazards(errs) {
  const groups = {};
  errs.forEach((e) => { (groups[e.type] || (groups[e.type] = [])).push(e.msg); });
  return groups;
}

function renderTokens(lineText) {
  const parts = lineText.split(/(\s+)/);
  return parts.map((p, i) => {
    if (/^\s+$/.test(p)) return <span key={i}>{p}</span>;
    let cls = 'var';
    const bare = p.replace(/[(),]/g, '');
    if (p === 'print' || p === 'def' || p === 'return') cls = 'fn';
    else if (p === '=' || /^[+\-*/%]=?$/.test(p)) cls = 'punc';
    else if (isNumericTok(bare)) cls = 'num';
    return <span key={i} className={cls}>{p}</span>;
  });
}

/* ============================================================
   EXPRESSION PARSER — nested/parenthesized expressions ke liye
   (jaise c = c*(x+y)). Simple regex sirf "operand OP operand" pakadta
   hai; iske aage kuch bhi (parentheses, chained operators) is chhote
   recursive-descent parser se AST mein todte hain, taaki compound
   expression ka har operator step-by-step animate ho sake.
   ============================================================ */
function tokenizeExpr(src) {
  const tokens = [];
  const re = /\s*(\d+\.?\d*|[A-Za-z_]\w*|[+\-*/%()])\s*/y;
  let pos = 0;
  while (pos < src.length) {
    re.lastIndex = pos;
    const m = re.exec(src);
    if (!m || m.index !== pos) return null; // koi anjaan character — bail out, 'declare' pe fallback hoga
    tokens.push(m[1]);
    pos = re.lastIndex;
  }
  return tokens;
}

// expr := term (('+'|'-') term)*
// term := factor (('*'|'/'|'%') factor)*
// factor := NUMBER | IDENT | '(' expr ')' | '-' factor
function parseExprAst(src) {
  const tokens = tokenizeExpr(src);
  if (!tokens || tokens.length === 0) return null;
  let i = 0;
  const peek = () => tokens[i];
  const next = () => tokens[i++];

  function parseFactor() {
    const t = peek();
    if (t === undefined) return null;
    if (t === '-') {
      next();
      const arg = parseFactor();
      if (!arg) return null;
      // '-5' matlab ek NEGATIVE NUMBER hai, "0 - 5" wala operation nahi — isliye plain number ke
      // upar wala unary minus seedha usi number ko negate kar deta hai (ek hi 'num' node), koi
      // extra fake subtraction-step animate nahi hoti. '-a' ya '-(expr)' jaise cases mein value
      // runtime pe hi pata chalti hai, isliye wahan 0-se-subtract wala bin-node hi rehta hai.
      if (arg.type === 'num') return { type: 'num', value: -arg.value };
      return { type: 'bin', op: '-', left: { type: 'num', value: 0 }, right: arg };
    }
    if (t === '(') {
      next();
      const inner = parseExpr();
      if (!inner || peek() !== ')') return null;
      next();
      return inner;
    }
    if (/^\d+\.?\d*$/.test(t)) { next(); return { type: 'num', value: Number(t) }; }
    if (/^[A-Za-z_]\w*$/.test(t)) { next(); return { type: 'var', name: t }; }
    return null;
  }
  function parseTerm() {
    let node = parseFactor();
    if (!node) return null;
    while (peek() === '*' || peek() === '/' || peek() === '%') {
      const op = next();
      const rhs = parseFactor();
      if (!rhs) return null;
      node = { type: 'bin', op, left: node, right: rhs };
    }
    return node;
  }
  function parseExpr() {
    let node = parseTerm();
    if (!node) return null;
    while (peek() === '+' || peek() === '-') {
      const op = next();
      const rhs = parseTerm();
      if (!rhs) return null;
      node = { type: 'bin', op, left: node, right: rhs };
    }
    return node;
  }

  const ast = parseExpr();
  if (!ast || i !== tokens.length) return null; // poora string consume nahi hua — invalid expression
  return ast;
}

// Literal operand (jaise `1`) ke liye dotted CONST box — operator circle ke just UPAR (absolute, circle ke saath move hota hai).
// litRefs.A / litRefs.B connectors ke endpoints hain (spawnDrawConnector literal box -> core).
function LitRow({ op, litRefs, inline = false }) {
  if (!op || (op.litA == null && op.litB == null && !op.copyA && !op.copyB)) return null;
  const box = (k, v) => (
    <div key={k} ref={(el) => { litRefs.current[k] = el; }} className="ov-litbox" data-connector-target={`literal:${k}`}>
      <div className="ov-litbox-name">const</div>
      <div className="ov-litbox-val">{String(v)}</div>
    </div>
  );
  // variable operand ki temporary dotted COPY (jaise `i = i + n` mein `n`): label = variable ka naam, value = padhi gayi value.
  // Same ref slot (litRefs.A/B) use hota hai, isliye connector wiring const box jaisi hi rehti hai.
  const copyBox = (k, c) => (
    <div key={k} ref={(el) => { litRefs.current[k] = el; }} className="ov-litbox copy" data-connector-target={`literal:${k}`}>
      <div className="ov-litbox-name">{dispName(c.name)}</div>
      <div className="ov-litbox-val">{String(c.val)}</div>
    </div>
  );
  const boxA = op.litA != null ? box('A', op.litA) : (op.copyA ? copyBox('A', op.copyA) : null);
  const boxB = op.litB != null ? box('B', op.litB) : (op.copyB ? copyBox('B', op.copyB) : null);
  // inline: const / copy boxes variables ki row ke andar, variable boxes ke SAME level par (operator circle ke upar float nahi)
  if (inline) return <>{boxA}{boxB}</>;
  return (
    <div className="ov-lit-row">
      {boxA}
      {boxB}
    </div>
  );
}

// SELF-UPDATE copy rule: `i = i + n` / `i += n` / `i = n + i` — result variable khud ek operand hai aur doosra operand koi AUR variable.
// Us doosre operand (`n`) ke liye temporary dotted box (const box jaisa) dikhta hai, taaki confusing na lage ki `n` kahan se aa raha hai.
// `i = i + 1` jaisi lines (literal operand) pehle jaisi: literal ka const box, `i` ka seedha connector. `c = a + b` jaisi lines untouched.
// Return: { copyA, copyB } — har ek {name, val} ya null.
function selfUpdateCopies(leftName, rightName, resultName, valLeft, valRight) {
  const none = { copyA: null, copyB: null };
  if (!resultName || !leftName || !rightName) return none;
  if (leftName === resultName && rightName !== resultName) return { copyA: null, copyB: { name: rightName, val: valRight } };
  if (rightName === resultName && leftName !== resultName) return { copyA: { name: leftName, val: valLeft }, copyB: null };
  return none;
}
// execution log mein kisi variable ki sabse recent value — function ke andar padha gaya GLOBAL (jaise `n`) us frame ke
// entry.variables mein nahi hota, isliye pehle isi entry, phir peeche ki entries mein dhundo.
function lookupVarValue(log, entry, name) {
  if (entry && entry.variables && Object.prototype.hasOwnProperty.call(entry.variables, name)) return entry.variables[name];
  const pos = Array.isArray(log) ? log.indexOf(entry) : -1;
  for (let i = (pos >= 0 ? pos : (log ? log.length : 0)) - 1; i >= 0; i--) {
    const v = log[i] && log[i].variables;
    if (v && Object.prototype.hasOwnProperty.call(v, name)) return v[name];
  }
  return undefined;
}
const numLit = (src) => (src && src.kind === 'num' ? src.value : null);

// AST ko post-order "steps" list mein todta hai — har binary operator apna ek animation step banega
function buildCompoundSteps(ast) {
  const steps = [];
  let counter = 0;
  function build(node) {
    if (node.type === 'num') return { kind: 'num', value: node.value };
    if (node.type === 'var') return { kind: 'var', name: node.name };
    const left = build(node.left);
    const right = build(node.right);
    const tempId = `tmp${counter++}`;
    steps.push({ op: node.op, left, right, tempId });
    return { kind: 'temp', tempId };
  }
  build(ast);
  return steps;
}

const EMPTY_SNAP = { revealedVars: {}, varOrder: [], tempOrder: [], tempValues: {}, consoleLines: [], pendingVars: {} };

// Refresh persistence: editor code + execution timeline checkpoint survive a browser reload.
const REFRESH_STATE_KEY = 'animation_visualizer_refresh_state_session_v1';

/* ============================================================
   USER NOTES — toolbar ke "Notes" button mein users ko dikhte hain.
   NAYA NOTE JODNE KA TAREEKA: neeche array ke SABSE UPAR (index 0) ek naya object daalo:
   { id: 'unique-id', date: '..', title: '..', text: '..' }
   id unique rakhna — index 0 ka id badalte hi button pe "naya note" wala dot dikhne lagta hai.
   ============================================================ */
const NOTES_SEEN_KEY = 'code_visualizer_notes_seen_v1';
const USER_NOTES = [
  {
    id: '2026-10-02-realtime-visualizer-toggle',
    date: '02 Oct 2026',
    title: 'Real-time Visualizer',
    text: 'ON: the visualization updates automatically as you type.\nOFF: it updates only when you click \u25B6 Visualise (Samples always run instantly).\nNote: with OFF, the Step buttons and Call Stack show the last run. After editing your code, click Visualise again.',
  },
];

// ============================================================
// SCOPE ALIASES (local vs global same-naam)
// Visualizer variables ko sirf NAAM se track karta hai. Isliye
//     def add(a, b):  x = a ...      <- local x
//     x = add(3, 4)                  <- global x (WAITING)
// dono ek hi box ban jaate the (waiting x ke andar local x ki value 3 dikhne lagti thi). Backend har entry par `scope`
// (function ka naam, None = module) aur us frame ke locals (`variables`) bhejta hai — toh yahan, SIRF jab kisi function ka
// local naam module-level (global) naam se takraata hai, us function ke andar us naam ko `naam__sc__func` alias de dete hain:
//   - entry.variables ke keys rename (original `__origVariables` mein), aur
//   - entry.__lineText = us line ka renamed text (parseLine isi ko padhta hai — dekho entryLineText)
// Jahan takraav nahi hota wahan KUCH nahi badalta. Display ke liye dispName()/dispNameScoped() alias hata dete hain.
// ============================================================
const SC_SEP = '__sc__';
const scBase = (n) => { const t = String(n); const i = t.indexOf(SC_SEP); return i < 0 ? t : t.slice(0, i); };
const scFn = (n) => { const t = String(n); const i = t.indexOf(SC_SEP); return i < 0 ? null : t.slice(i + SC_SEP.length); };
const dispName = (n) => scBase(n);
const stripAliases = (t) => (typeof t === 'string' && t.includes(SC_SEP) ? t.replace(/([A-Za-z_]\w*?)__sc__[A-Za-z_]\w*/g, '$1') : t);
const dispNameScoped = (n) => { const f = scFn(n); return f ? `${scBase(n)} \u00b7 ${f}` : String(n); };
// entry ki line ka text — alias laga ho toh renamed, warna editor ka asli text
const entryLineText = (ls, e) => ((e && e.__lineText != null) ? e.__lineText : ((ls && e && ls[e.line - 1]) || ''));

function renameIdents(text, amap) {
  return text.replace(/("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|#.*$)|([A-Za-z_]\w*)/g, (m, lit, id, off, whole) => {
    if (lit !== undefined) return m;
    if (off > 0 && whole[off - 1] === '.') return m;
    return Object.prototype.hasOwnProperty.call(amap, id) ? amap[id] : m;
  });
}

// Function body mein `global x` / `global x, y` se declare hue naam. Aise naam us function ke LOCAL nahi hain — woh seedha
// module-level (global) box ko hi update karte hain, isliye na unhe alias milna chahiye (`x · func` alag box) aur na
// return par unka var-row drop hona chahiye.
function declaredGlobalsInRange(lines, range) {
  const out = new Set();
  if (!range) return out;
  for (let ln = range.defLine + 1; ln <= range.endLine; ln++) {
    const p = parseLine(lines[ln - 1] || '');
    if (p.type === 'scope_decl' && p.kind === 'global') p.names.forEach((n) => out.add(n));
  }
  return out;
}

function applyScopeAliases(entries, lines) {
  // idempotent: pichhli pass ka alias pehle hata do (entries same objects hain, in-place mutate hoti hain)
  entries.forEach((e) => {
    if (Object.prototype.hasOwnProperty.call(e, '__origVariables')) { e.variables = e.__origVariables; delete e.__origVariables; }
    if (e.__lineText !== undefined) delete e.__lineText;
  });
  // 1) module-level (global) assigned names
  const globals = new Set();
  const addAssigned = (parsed, into) => {
    if (parsed.type === 'declare' || parsed.type === 'operation' || parsed.type === 'compound') into.add(parsed.name);
    else if (parsed.type === 'loop' && parsed.kind === 'for') into.add(parsed.loopVar);
  };
  entries.forEach((e) => {
    if ((e.scope ?? null) === null) addAssigned(parseLine(lines[e.line - 1] || ''), globals);
  });
  if (!globals.size) return entries;
  // 2) har function ke liye: uski body mein assign hone wale naam ∩ globals − params
  const aliasByFn = {};
  const mapFor = (fname) => {
    if (fname in aliasByFn) return aliasByFn[fname];
    let amap = null;
    const range = findFuncRange(lines, fname);
    if (range) {
      const assigned = new Set();
      for (let ln = range.defLine + 1; ln <= range.endLine; ln++) addAssigned(parseLine(lines[ln - 1] || ''), assigned);
      const defM = /^\s*def\s+\w+\s*\((.*)\)\s*(?:->[^:]*)?:/.exec(lines[range.defLine - 1] || '');
      const params = new Set(defM ? parseFuncParams(defM[1]) : []);
      const declGlobal = declaredGlobalsInRange(lines, range);
      const names = [...assigned].filter((n) => globals.has(n) && !params.has(n) && !declGlobal.has(n));
      if (names.length) { amap = {}; names.forEach((n) => { amap[n] = `${n}${SC_SEP}${fname}`; }); }
    }
    aliasByFn[fname] = amap;
    return amap;
  };
  entries.forEach((e) => {
    const fname = e.scope;
    if (typeof fname !== 'string' || !fname) return;
    const amap = mapFor(fname);
    if (!amap) return;
    e.__origVariables = e.variables;
    if (e.variables && typeof e.variables === 'object') {
      const nv = {};
      Object.keys(e.variables).forEach((k) => { nv[Object.prototype.hasOwnProperty.call(amap, k) ? amap[k] : k] = e.variables[k]; });
      e.variables = nv;
    }
    const raw = lines[e.line - 1] || '';
    const renamed = renameIdents(raw, amap);
    if (renamed !== raw) e.__lineText = renamed;
  });
  return entries;
}

// ============================================================
// LOCALS DROP ON RETURN
// Function return hone par uske locals (y, result, aliased `x · add` wagairah) ke var-row hat jaane chahiye — Python mein
// frame khatam = locals khatam. Yahan har 'return'/'call+return' entry pe `__dropLocals` (var-row naam ki list) stamp hoti hai.
//  - Params skip hain (unka var-row hota hi nahi), sirf body mein assign hue naam (aliased ho toh `naam__sc__func`).
//  - Recursion: saare calls ek hi key share karte hain, isliye drop SIRF tab jab us function ka koi aur frame active na ho.
//  - Auto-play, Step Forward/Back aur edit-time final snap — teeno isi list se chalte hain.
// ============================================================
function stampLocalDrops(entries, lines) {
  entries.forEach((e) => { e.__dropLocals = undefined; });
  const isAssign = (p) => p.type === 'declare' || p.type === 'operation' || p.type === 'compound';
  const globals = new Set();
  entries.forEach((e) => {
    if ((e.scope ?? null) !== null) return;
    const p = parseLine(lines[e.line - 1] || '');
    if (isAssign(p)) globals.add(p.name);
    else if (p.type === 'loop' && p.kind === 'for') globals.add(p.loopVar);
  });
  const rowsByFn = {};
  const rowsFor = (fname) => {
    if (fname in rowsByFn) return rowsByFn[fname];
    let rows = [];
    const range = findFuncRange(lines, fname);
    if (range) {
      const assigned = new Set();
      for (let ln = range.defLine + 1; ln <= range.endLine; ln++) {
        const p = parseLine(lines[ln - 1] || '');
        if (isAssign(p)) assigned.add(p.name);
        else if (p.type === 'loop' && p.kind === 'for') assigned.add(p.loopVar);
      }
      const defM = /^\s*def\s+\w+\s*\((.*)\)\s*(?:->[^:]*)?:/.exec(lines[range.defLine - 1] || '');
      const params = new Set(defM ? parseFuncParams(defM[1]) : []);
      const declGlobal = declaredGlobalsInRange(lines, range);
      rows = [...assigned].filter((n) => !params.has(n) && !declGlobal.has(n)).map((n) => (globals.has(n) ? `${n}${SC_SEP}${fname}` : n));
    }
    rowsByFn[fname] = rows;
    return rows;
  };
  const active = {};
  entries.forEach((e) => {
    const fname = (typeof e.scope === 'string' && e.scope) ? e.scope : e.function_name;
    if (!fname) return;
    if (e.call_event === 'call' || e.call_event === 'call+return') active[fname] = (active[fname] || 0) + 1;
    if (e.call_event === 'return' || e.call_event === 'call+return') {
      active[fname] = Math.max(0, (active[fname] || 1) - 1);
      if (active[fname] === 0) { const rows = rowsFor(fname); if (rows.length) e.__dropLocals = rows; }
    }
  });
  return entries;
}

// ============================================================
// CALL-ASSIGNMENT EXECUTION ORDER  (x = add(3, 4))
// Backend aisi line ka entry callee ki body se PEHLE log karta hai (us entry mein x pe result pehle se
// dikhta hai). Visual order ye hona chahiye:
//     CALL/WAIT -> FUNCTION EXECUTION -> RETURN -> ASSIGN RESULT
// Isliye yahan (ek hi pure function, validLog banate waqt) us line ke entry ko apne callee-block ke BAAD
// move karte hain, aur callee ke 'call' entries ko tag karte hain:
//   __callerLine   : call connector ka source (caller line)
//   __pendingAssign: pehla callee call — yahin se `x` WAITING box dikhna shuru hota hai
//   __assignName   : jis call ka return seedha waiting `x` box tak jaata hai (sirf `x = fn(...)` pure call)
// aur moved entry ko: __callAssign, __pureCall, __callFailed (callee kabhi return nahi hua = error).
// Agar callee function ki pehli line khud call-assign ho (call_event='call'), toh entry apni jagah rehti hai
// (frame push ke liye) sirf `__deferAssign` ke saath, aur assignment ka clone block ke baad aata hai.
// Nested calls: block ke andar recursion se wahi rule har depth pe lagta hai. Agar pattern match na ho
// (ya log pehle se sahi order mein ho) toh kuch bhi move nahi hota.
// ============================================================
const pendingAdd = (p, n) => ({ ...p, [n]: p[n] === 'failed' ? 1 : (p[n] || 0) + 1 });
const pendingDone = (p, n) => {
  const c = p[n];
  if (c === 'failed' || !c || c <= 1) { const q = { ...p }; delete q[n]; return q; }
  return { ...p, [n]: c - 1 };
};
const pendingFail = (p, n) => ({ ...p, [n]: 'failed' });

// POST-CALL EXPRESSION:  x = f(g(2)) + 1  |  x = f(1) * 2 + g(3)  |  x = (f(1) + 2) * k
// Return ke baad bacha hua poora arithmetic expression compound-animation ke steps mein tootta hai. Har top-level call ek
// placeholder (`__c0`, `__c1`...) ban jaata hai jiski value uske RETURN value se aati hai (rets: reorderCallAssignments se,
// evaluation order mein) — screen pe woh dotted copy box `f()` ke roop mein dikhta hai (src.kind === 'call').
// Pattern clear na ho (comparison, ternary, strings, untraced calls jaise len()/range(), non-numeric return) toh null —
// tab purana behaviour (anchor -> x connector) hi chalta hai.
function callExprStepsFor(expr, entry) {
  const rets = entry && entry.__callRets;
  const str = String(expr || '').trim();
  if (!str || !Array.isArray(rets) || !rets.length) return null;
  if (/["'`\[\]{}]/.test(str) || /\b(if|else|and|or|not|in|is|lambda)\b/.test(str)) return null;
  let out = '', i = 0, ri = 0;
  const vals = {};
  while (i < str.length) {
    const m = /^([A-Za-z_]\w*)\s*\(/.exec(str.slice(i));
    if (m && !(i > 0 && /\w/.test(str[i - 1]))) {
      let d = 0, j = i + m[0].length - 1;
      for (; j < str.length; j++) {
        if (str[j] === '(') d++;
        else if (str[j] === ')') { d--; if (d === 0) break; }
      }
      if (j >= str.length) return null;
      const cnt = (str.slice(i, j + 1).match(/[A-Za-z_]\w*\s*\(/g) || []).length;
      ri += cnt;
      const r = rets[ri - 1];
      if (!r || r.name !== m[1] || typeof r.value !== 'number' || !Number.isFinite(r.value)) return null;
      const id = `__c${Object.keys(vals).length}`;
      vals[id] = { label: `${m[1]}()`, value: r.value };
      out += id; i = j + 1;
    } else { out += str[i]; i++; }
  }
  if (ri !== rets.length || !Object.keys(vals).length) return null;
  const ast = parseExprAst(out);
  if (!ast || ast.type !== 'bin') return null;
  const conv = (src) => ((src.kind === 'var' && vals[src.name]) ? { kind: 'call', label: vals[src.name].label, value: vals[src.name].value } : src);
  return buildCompoundSteps(ast).map((st) => ({ ...st, left: conv(st.left), right: conv(st.right) }));
}

function reorderCallAssignments(base, lines) {
  const depthOf = (e) => e.call_depth ?? 0;
  const isCallEv = (e) => e.call_event === 'call' || e.call_event === 'call+return';
  const isRetEv = (e) => e.call_event === 'return' || e.call_event === 'call+return';
  const calledNames = (rhs) => {
    const out = new Set(); const re = /([A-Za-z_]\w*)\s*\(/g; let m;
    while ((m = re.exec(rhs))) out.add(m[1]);
    return out;
  };
  const isSingleCall = (rhs) => {
    const m = rhs.match(/^[A-Za-z_]\w*\s*\(/);
    if (!m) return false;
    let d = 0;
    for (let i = m[0].length - 1; i < rhs.length; i++) {
      if (rhs[i] === '(') d++;
      else if (rhs[i] === ')') { d--; if (d === 0) return i === rhs.length - 1; }
    }
    return false;
  };
  base.forEach((e) => {
    e.__callAssign = undefined; e.__callFailed = undefined; e.__pureCall = undefined; e.__deferAssign = undefined;
    e.__pendingAssign = undefined; e.__assignName = undefined; e.__callerLine = undefined; e.__deferBody = undefined;
    e.__callRets = undefined;
  });
  const run = (list) => {
    const out = [];
    let i = 0;
    while (i < list.length) {
      const e = list[i];
      const parsed = parseLine(lines[e.line - 1] || '');
      // print(fn(...)): declare jaisa hi reorder — output callee ke return ke BAAD (aur callee ke andar ke prints usse PEHLE, jaisa
      // real Python mein). Waiting box / assign nahi hota, isliye sirf entry ko block ke baad move karte hain. 'call'/'call+return'
      // wali print line (function ki pehli line) abhi purane order mein hi rehti hai.
      const isDeclareCall = parsed.type === 'declare' && e.call_event !== 'call+return';
      const isPrintCall = parsed.type === 'print' && (!e.call_event || e.call_event === 'return');
      if (isDeclareCall || isPrintCall) {
        const d = depthOf(e);
        let j = i + 1;
        while (j < list.length && depthOf(list[j]) > d) j++;
        const block = list.slice(i + 1, j);
        const rhs = (parsed.expr || '').trim();
        const names = calledNames(rhs);
        const kids = block.filter((b) => isCallEv(b) && depthOf(b) === d + 1 && names.has(b.function_name));
        if (block.length && kids.length && isCallEv(block[0]) && depthOf(block[0]) === d + 1 && names.has(block[0].function_name)) {
          let bal = 0, ok = true;
          block.forEach((b) => { if (isCallEv(b)) bal++; if (isRetEv(b)) bal--; if (bal < 0) ok = false; });
          const balanced = ok && bal === 0;
          const pure = isSingleCall(rhs);
          kids.forEach((k) => { k.__callerLine = e.line; });
          if (isDeclareCall) {
            kids[0].__pendingAssign = parsed.name;
            if (pure) kids[kids.length - 1].__assignName = parsed.name;
          }
          const inner = run(block);
          let asg = e;
          if (isDeclareCall && e.call_event === 'call') {
            e.__deferAssign = true;
            asg = { ...e, call_event: null, function_name: null, parameters: null, arguments: null, return_value: null, __deferAssign: undefined, __pendingAssign: undefined, __assignName: undefined, __callerLine: undefined };
            out.push(e, ...inner);
          } else {
            out.push(...inner);
          }
          if (isDeclareCall) { asg.__callAssign = true; asg.__pureCall = pure; asg.__callFailed = !balanced || !!e.error; } // error = callee crash YA assign line khud error
          if (isDeclareCall && !pure && balanced) {
            // top-level calls (depth d+1) ke return values, evaluation order mein — post-call operator (`+ 1`) ke operand ke liye
            const rets = []; const nameStack = [];
            block.forEach((b) => {
              if (depthOf(b) !== d + 1) return;
              if (b.call_event === 'call+return') rets.push({ name: b.function_name, value: b.return_value });
              else if (b.call_event === 'call') nameStack.push(b.function_name);
              else if (b.call_event === 'return') rets.push({ name: nameStack.pop(), value: b.return_value });
            });
            asg.__callRets = rets;
          }
          out.push(asg);
          i = j;
          continue;
        }
      }
      // CONDITIONS / LOOP HEADERS / RETURN lines jinke andar call hai:  if f(x) > 2:  |  while f(i) < 5:  |
      // for i in range(f(3)):  |  return n * fact(n-1)
      // Backend line-entry callee block se PEHLE log karta hai, lekin logical order hai:
      //     CALL -> FUNCTION BODY -> RETURN -> (ab) condition/loop-check/return resolve hota hai.
      // Isliye entry ko apne (balanced) callee block ke BAAD le jaate hain (same object, identity safe).
      // Sirf tab jab block pura balanced ho (callee crash = jaisa tha waisa) aur entry khud 'call' event na ho.
      // Recursion: `return n * fact(n-1)` outer frame ka return ab inner frames ke return ke BAAD aata hai.
      // Single-line body (`call+return`) ho toh frame PUSH pehle rehta hai aur RETURN block ke baad (do entries).
      {
        const isIfElif = parsed.type === 'condition' && (parsed.kind === 'if' || parsed.kind === 'elif' || parsed.kind === 'match');
        const isLoopHdr = parsed.type === 'loop';
        const isRetLine = parsed.type === 'return';
        const exprText = isIfElif ? parsed.condition
          : isLoopHdr ? (parsed.kind === 'for' ? parsed.iterable : parsed.condition)
          : isRetLine ? parsed.expr : null;
        // Function ki PEHLI line khud condition ho (`def f(n): if g(n) > 0:`) toh entry pe call_event='call' hota hai:
        // wahan entry (frame push) apni jagah rehti hai sirf __deferBody ke saath, aur condition ka clone callee block ke BAAD aata hai.
        // Loop header (`while g(n):` / `for i in range(g(n)):`) bhi agar function ki PEHLI line ho toh uski entry pe
        // call_event='call' hota hai — condition jaisa hi treatment: frame push yahin, loop-check callee ke return ke BAAD (clone).
        const firstLineCond = ((isIfElif || isLoopHdr) && e.call_event === 'call');
        const evOk = isRetLine ? (e.call_event !== 'call') : ((isIfElif || isLoopHdr) ? (!isCallEv(e) || firstLineCond) : !isCallEv(e));
        if (exprText && evOk && !e.error) {
          const d = depthOf(e);
          let j = i + 1;
          while (j < list.length && depthOf(list[j]) > d) j++;
          const block = list.slice(i + 1, j);
          const names = calledNames(exprText);
          if (block.length && isCallEv(block[0]) && depthOf(block[0]) === d + 1 && names.has(block[0].function_name)) {
            let bal = 0, ok = true;
            block.forEach((b) => { if (isCallEv(b)) bal++; if (isRetEv(b)) bal--; if (bal < 0) ok = false; });
            if (ok && bal === 0) {
              block.filter((b) => isCallEv(b) && depthOf(b) === d + 1 && names.has(b.function_name)).forEach((k) => { k.__callerLine = e.line; });
              const inner = run(block);
              if (isRetLine && e.call_event === 'call+return') {
                out.push({ ...e, call_event: 'call', return_value: null }, ...inner, { ...e, call_event: 'return' });
              } else if (firstLineCond) {
                e.__deferBody = true; // frame push yahin, condition ka diamond body ke baad (clone)
                out.push(e, ...inner, { ...e, call_event: null, parameters: null, arguments: null, return_value: null, __deferBody: undefined, __callerLine: undefined });
              } else {
                out.push(...inner, e);
              }
              i = j;
              continue;
            }
          }
        }
      }
      out.push(e);
      i++;
    }
    return out;
  };
  return run(base);
}

// Poore execution_log ko ek FLAT global steps list mein todta hai — har declare/print/single-operator
// EK step, aur compound expression ka har operator bhi apna ALAG step. Har step apni "after" snapshot
// bhi saath le jaata hai (us step ke baad state kaisi dikhni chahiye) — taaki Step Forward/Back buttons
// bina dobara-compute kiye seedha kisi bhi step pe jump/animate kar sakein, aage ya peeche.
function buildAllSteps(executionLog, lines) {
  const steps = [];
  let revealedVars = {}, varOrder = [], tempOrder = [], tempValues = {}, consoleLines = [], pendingVars = {};
  const snap = () => ({
    revealedVars: { ...revealedVars }, varOrder: [...varOrder],
    tempOrder: [...tempOrder], tempValues: { ...tempValues }, consoleLines: [...consoleLines],
    pendingVars: { ...pendingVars },
  });
  const asSrc = (tok) => (isNumericTok(tok) ? { kind: 'num', value: Number(tok) } : { kind: 'var', name: tok });
  // function return pe uske locals hatao (entry.__dropLocals, stampLocalDrops se). Explicit `return` line pe turant
  // (us step ke `after` mein); implicit return (last line declare/op/print) pe NEXT entry ke start pe, warna us step ka
  // apna declare/op animation hi toot jaata (var `after` se hi gayab).
  let pendingDrop = null;
  const dropLocals = (names) => {
    if (!names || !names.length) return;
    const gone = new Set(names);
    varOrder = varOrder.filter((n) => !gone.has(n));
    const nr = { ...revealedVars }; names.forEach((n) => { delete nr[n]; }); revealedVars = nr;
  };

  executionLog.forEach((entry, entryIndex) => {
    if (pendingDrop) { dropLocals(pendingDrop); pendingDrop = null; }
    const parsed = parseLine(entryLineText(lines, entry));
    if (entry.__dropLocals && parsed.type !== 'return') pendingDrop = entry.__dropLocals;
    // x = fn(...): pehle callee call se hi `x` WAITING ho jaata hai (is entry ka step snapshot isse include karega)
    if (entry.__pendingAssign) pendingVars = pendingAdd(pendingVars, entry.__pendingAssign);
    // function-call metadata backend se seedha entry pe aata hai (kisi bhi statement-type
    // ke saath overlap ho sakta hai — jaise function ki PEHLI line khud ek 'declare' bhi ho
    // sakti hai AUR call_event='call' bhi) — isliye ise ek alag 'kind' banane ki jagah, is
    // entry se banne waale HAR step pe attach karte hain taaki animation-layer ko dono
    // signal (normal statement + call/return context) ek hi jagah milein
    const callSteps = (parsed.type === 'declare' && entry.__callAssign && !entry.__pureCall && !entry.__callFailed && !entry.__deferAssign)
      ? callExprStepsFor(parsed.expr, entry) : null;
    const callMeta = {
      scope: entry.scope ?? null,
      callDepth: entry.call_depth ?? 0,
      callEvent: entry.call_event ?? null,
      functionName: entry.function_name ?? null,
      parameters: entry.parameters ?? null,
      arguments: entry.arguments ?? null,
      returnValue: entry.return_value ?? null,
    };
    const pushStep = (step) => steps.push({ ...step, ...callMeta });

    if (entry.__deferBody) {
      // function ki pehli line condition hai jisme nested call hai — yahan sirf frame push; diamond callee return ke baad (clone entry)
      pushStep({ kind: 'call_stmt', line: entry.line, name: null, after: snap(), entryIndex });
    } else if (parsed.type === 'declare' && entry.__deferAssign) {
      // function ki pehli line call-assign hai — assignment baad mein (callee return ke baad) aayegi
      pushStep({ kind: 'call_stmt', line: entry.line, name: parsed.name, after: snap(), entryIndex });
    } else if (parsed.type === 'declare' && entry.__callAssign && entry.__callFailed) {
      // callee error se kabhi return nahi hua — waiting box value nahi banta, failed mark hota hai
      pendingVars = pendingFail(pendingVars, parsed.name);
      pushStep({ kind: 'call_stmt', line: entry.line, name: parsed.name, failed: true, after: snap(), entryIndex });
    } else if (parsed.type === 'declare' && entry.__callAssign && !entry.__pureCall && callSteps) {
      // x = f(g(2)) + 1: call(s) -> return(s) -> (ab) bacha hua expression operator-by-operator -> x ko value
      const computed = {};
      const val = (src) => (src.kind === 'num' ? src.value : src.kind === 'var' ? Number(entry.variables?.[src.name]) : src.kind === 'call' ? Number(src.value) : computed[src.tempId]);
      callSteps.forEach((st, k) => {
        const isFinal = k === callSteps.length - 1;
        const a = val(st.left), b = val(st.right);
        const resultVal = isFinal ? Number(entry.variables?.[parsed.name])
          : st.op === '+' ? a + b : st.op === '-' ? a - b : st.op === '*' ? a * b : st.op === '/' ? a / b : a % b;
        computed[st.tempId] = resultVal;
        [st.left, st.right].forEach((src) => {
          if (src.kind === 'temp') {
            tempOrder = tempOrder.filter((id) => id !== src.tempId);
            const nv = { ...tempValues }; delete nv[src.tempId]; tempValues = nv;
          }
        });
        if (isFinal) {
          pendingVars = pendingDone(pendingVars, parsed.name);
          revealedVars = { ...revealedVars, [parsed.name]: resultVal };
          varOrder = varOrder.includes(parsed.name) ? varOrder : [...varOrder, parsed.name];
        } else {
          tempValues = { ...tempValues, [st.tempId]: resultVal };
          tempOrder = [...tempOrder, st.tempId];
        }
        pushStep({
          kind: 'op', line: entry.line, operator: st.op, left: st.left, right: st.right,
          isFinal, callAssign: isFinal, name: isFinal ? parsed.name : null, tempId: isFinal ? null : st.tempId,
          after: snap(), entryIndex,
        });
      });
    } else if (parsed.type === 'declare') {
      if (entry.__callAssign) pendingVars = pendingDone(pendingVars, parsed.name);
      revealedVars = { ...revealedVars, [parsed.name]: entry.variables?.[parsed.name] };
      varOrder = varOrder.includes(parsed.name) ? varOrder : [...varOrder, parsed.name];
      pushStep({ kind: 'declare', line: entry.line, name: parsed.name, after: snap(), entryIndex });
    } else if (parsed.type === 'print' && entry.output != null) {
      consoleLines = [...consoleLines, entry.output];
      pushStep({ kind: 'print', line: entry.line, output: entry.output, after: snap(), entryIndex });
    } else if (parsed.type === 'operation') {
      const resultVal = entry.variables?.[parsed.name];
      revealedVars = { ...revealedVars, [parsed.name]: resultVal };
      varOrder = varOrder.includes(parsed.name) ? varOrder : [...varOrder, parsed.name];
      pushStep({
        kind: 'op', line: entry.line, operator: parsed.operator,
        left: asSrc(parsed.opA), right: asSrc(parsed.opB),
        isFinal: true, name: parsed.name, after: snap(), entryIndex,
      });
    } else if (parsed.type === 'compound') {
      const subSteps = buildCompoundSteps(parsed.ast);
      const computed = {};
      const val = (src) => (src.kind === 'num' ? src.value : src.kind === 'var' ? Number(entry.variables?.[src.name]) : computed[src.tempId]);
      subSteps.forEach((s, i) => {
        const isFinal = i === subSteps.length - 1;
        const a = val(s.left), b = val(s.right);
        const resultVal = isFinal ? Number(entry.variables?.[parsed.name])
          : s.op === '+' ? a + b : s.op === '-' ? a - b : s.op === '*' ? a * b : s.op === '/' ? a / b : a % b;
        computed[s.tempId] = resultVal;
        [s.left, s.right].forEach((src) => {
          if (src.kind === 'temp') {
            tempOrder = tempOrder.filter((id) => id !== src.tempId);
            const nv = { ...tempValues }; delete nv[src.tempId]; tempValues = nv;
          }
        });
        if (isFinal) {
          revealedVars = { ...revealedVars, [parsed.name]: resultVal };
          varOrder = varOrder.includes(parsed.name) ? varOrder : [...varOrder, parsed.name];
        } else {
          tempValues = { ...tempValues, [s.tempId]: resultVal };
          tempOrder = [...tempOrder, s.tempId];
        }
        pushStep({
          kind: 'op', line: entry.line, operator: s.op, left: s.left, right: s.right,
          isFinal, name: isFinal ? parsed.name : null, tempId: isFinal ? null : s.tempId,
          after: snap(), entryIndex,
        });
      });
    } else if (parsed.type === 'loop') {
      // Loop headers are real timeline events too.  They were previously handled by
      // the auto-play engine but omitted from allSteps, which meant Step Back/Forward
      // could never land on a loop header.  In particular, rewinding from the end
      // skipped the loop visual entirely. Keep a dedicated loop step so manual
      // stepping has the same structural event that auto-play already animates.
      pushStep({
        kind: 'loop', line: entry.line, blockType: parsed.kind,
        iteration: entry.iteration ?? null,
        loopVar: parsed.kind === 'for' ? parsed.loopVar : null,
        loopVarValue: parsed.kind === 'for' ? entry.variables?.[parsed.loopVar] : null,
        condition: parsed.kind === 'while' ? stripAliases(entry.condition ?? parsed.condition) : null,
        conditionResult: parsed.kind === 'while'
          ? (typeof entry.condition_result === 'boolean' ? entry.condition_result : null)
          : null,
        exit: !!entry.loop_exit,
        after: snap(), entryIndex,
      });
    } else if (parsed.type === 'condition' && parsed.kind === 'case') {
      // 'case ...:' line — alag step/diamond nahi; uska result match header ke diamond mein hi dikhta hai
    } else if (parsed.type === 'condition' && parsed.kind === 'match') {
      const sw = resolveSwitchFromTrace(lines, executionLog, entryIndex);
      pushStep({
        kind: 'condition', line: entry.line, blockType: 'match', text: stripAliases(parsed.condition),
        subjectLabel: switchSubjectLabel(parsed.condition, entry.variables),
        result: sw.matchedLine != null, cases: sw.cases, matchedLine: sw.matchedLine,
        after: snap(), entryIndex,
      });
    } else if (parsed.type === 'condition') {
      // condition khud koi variable change nahi karta — 'after' snapshot 'before' jaisa hi hai,
      // bas diamond animation ke liye zaroori info (blockType/text/result) carry karta hai
      const blockType = parsed.kind;
      const condText = stripAliases(entry.condition ?? parsed.condition);
      const result = blockType === 'else' ? true
        : (typeof entry.condition_result === 'boolean' ? entry.condition_result : null);
      pushStep({ kind: 'condition', line: entry.line, blockType, text: condText, result, after: snap(), entryIndex });
    } else if (parsed.type === 'funcdef') {
      // def-line — koi variable change nahi hoti, bas signature (naam+params) dikhana hai.
      // 'after' snapshot unchanged rehta hai (declare/op ki tarah) — sirf navigation ke
      // liye ek dedicated step, jaise loop-header ka bhi hai.
      pushStep({ kind: 'funcdef', line: entry.line, name: parsed.name, params: parsed.params, after: snap(), entryIndex });
    } else if (parsed.type === 'return') {
      // return-statement — value already callMeta.returnValue mein hai (backend ke
      // 'return' trace-event se). Yahan bhi variables snapshot change nahi hota — asli
      // "return value caller tak pahunchi" wala state-change us CALLER ki agli line pe
      // hoga (jahan uska result kisi var mein assign/print hota hai, jo apna normal
      // declare/op step already generate karta hai).
      dropLocals(entry.__dropLocals); // frame khatam = locals khatam (recursion mein sirf outermost return pe)
      pushStep({ kind: 'return', line: entry.line, expr: parsed.expr, after: snap(), entryIndex });
    } else if (parsed.type === 'call_stmt') {
      // function ko bina kisi assignment ke, standalone statement ki tarah call kiya
      // gaya (jaise "log(x)") — koi naya variable reveal nahi hota, sirf navigation
      // ke liye ek step, call-metadata (callMeta) ke saath.
      pushStep({ kind: 'call_stmt', line: entry.line, name: parsed.name, after: snap(), entryIndex });
    }
  });
  // log ke aakhri entry ne implicit return kiya ho (koi agla entry nahi jahan drop lag sake) — locals tab bhi hatne chahiye.
  // Alag no-op 'call_stmt' step (sirf snapshot apply hota hai) jisme drop ho chuka hai; entryIndex last entry wala hi,
  // taaki compound jaisa "same entry ke atomic steps" grouping chalti rahe.
  if (pendingDrop && steps.length) {
    dropLocals(pendingDrop); pendingDrop = null;
    const last = steps[steps.length - 1];
    steps.push({ kind: 'call_stmt', line: last.line, name: null, after: snap(), entryIndex: last.entryIndex });
  }
  return steps;
}

/* ============================================================
   CURVE HELPERS — dono animation engines yehi curve math share karte hain
   ============================================================ */
// sphere-reference jaisa: seedha-si eased cubic bezier (declare/operation ke liye)
// offset: jab multiple connectors ek saath active hon, unke control points ko thoda vertically spread karta hai
// taaki lines ek dusre ke upar overlap na ho — har curve apna alag "lane" leke chalti hai.
function drawCurve(start, end, offset = 0) {
  // CANONICAL VARIABLE-CONNECTOR S: every editor -> visualizer connector reuses this exact primitive.
  // The same REAL S-language as the function connector: the first control
  // point bows to one side of the source->target trajectory and the second
  // bows to the opposite side. This creates a visible inflection instead of
  // the single C-shaped sweep the old midpoint curve produced.
  const dx = end.x - start.x;
  const dy = end.y - start.y;
  const distanceX = Math.abs(dx);
  const signX = dx >= 0 ? 1 : -1;
  const lead = Math.min(96, Math.max(20, distanceX * 0.28));
  const c1x = start.x + signX * lead;
  const c2x = end.x - signX * lead;
  const amplitude = Math.min(64, Math.max(18, Math.hypot(dx, dy) * 0.12));
  const signY = dy >= 0 ? 1 : -1;
  const c1y = start.y - signY * amplitude + offset;
  const c2y = end.y + signY * amplitude + offset;
  return `M ${start.x} ${start.y} C ${c1x} ${c1y}, ${c2x} ${c2y}, ${end.x} ${end.y}`;
}

// Shared "flowing link S" primitive: both control points sit at the horizontal
// MIDPOINT between start and end (c1x === c2x), each at its own endpoint's y.
// Because the x pull is spread across the whole path instead of concentrated near
// the ends (or flipped by the sign of dy, like the old amplitude-based curves),
// the bend is gradual everywhere, naturally proportional to the connector's own
// length, and — critically — it can never fold back into a loop/pretzel shape,
// which is what the old amplitude+signY math did whenever start and end were
// nearly vertically stacked (e.g. a function call directly below its definition,
// both at the same indentation): that formula's first control point pushed AWAY
// from the real target direction before swinging back, drawing a visible curl.
function drawMidpointS(start, end, offset = 0) {
  const dx = end.x - start.x;
  const leadX = dx * 0.5;
  const c1x = start.x + leadX;
  const c2x = end.x - leadX;
  const lane = offset * 0.3;
  return `M ${start.x} ${start.y} C ${c1x} ${start.y + lane}, ${c2x} ${end.y + lane}, ${end.x} ${end.y}`;
}

// Function-call connectors are intentionally calmer than declare/operation connectors.
// A call is a semantic link between two source lines, so it should read as a controlled
// route rather than a large elastic arc. Keep the bend bounded even when the two lines
// are far apart or the editor is being scrolled.
//
// This now reuses drawMidpointS — the SAME primitive declare/print/loop/operation
// connectors use — instead of its own separate amplitude+signY formula. That old
// formula bowed c1/c2 to sides chosen by the SIGN of dx/dy, which for a call sitting
// almost directly above/below its definition (dx≈0) made the curve leave the start
// point heading the WRONG way first, curling into a tight loop before reaching the
// target. drawMidpointS has no such sign-flip: its bend is a plain fraction of dx, so
// it degrades gracefully to a gentle, direct line exactly when the two lines are close
// together or vertically stacked, and gives a full flowing S when they're far apart.
function drawCallCurve(start, end, offset = 0) {
  return drawMidpointS(start, end, offset);
}

// Editor -> visualizer connectors must leave the editor through its RIGHT edge and then
// stay in the visualizer. A normal midpoint Bezier can bow back over the editor when the
// viz element is moved/zoomed, because the SVG itself spans the whole viewport. Route these
// connectors through a small corridor just outside the editor instead. Function-call
// connectors are excluded: both of their endpoints intentionally live in the code editor.
function isEditorAnchor(el) {
  return !!(el?.classList?.contains('ov-anchor-dot'));
}

function drawRoutedConnector(start, end, fromEl, toEl, offset = 0, type = 'declare') {
  if (type === 'call' || type === 'funcreturn') return drawCallCurve(start, end, offset);

  // Every editor <-> visualizer connector (declare, loop, print) is one smooth,
  // continuously-bending "S", not two sharp corners joined by a straight middle.
  //
  // drawCurve (tried just before this) put its control points close to start/end
  // in x (a small `lead`) but far from them in y (a separate `amplitude`) — that
  // combination makes the curve whip sharply right at the endpoints, then run
  // almost straight through the middle where nothing pulls it anymore. Bad both
  // ways: a fixed corridor collapsed/hooked (see history above); amplitude gave
  // sharp-then-flat.
  //
  // The fix: put BOTH control points at the horizontal MIDPOINT between start
  // and end (c1x === c2x == midpoint), each sitting at its own endpoint's y.
  // This is the standard flowing "link" S-curve — because the x pull is spread
  // across the ENTIRE path instead of concentrated near the ends, the bend is
  // gradual and continuous everywhere, with no straight segment and no kink.
  // It is naturally proportional (pure fraction of dx), so the pattern holds at
  // any connector length/angle without any fixed corridor or clamp to fight.
  //
  // NOTE: there is deliberately NO minimum/floor on this lead. An earlier version
  // added `Math.max(..., 24)` as a defensive guard against a perfectly-vertical
  // (dx=0) edge case, but that fixed 24px push is exactly what made SHORT
  // connectors (operator -> variable, often just a few dozen px apart) bend far
  // more than their own length justified — a big forced "S" got stamped onto a
  // tiny hop. Leaving lead as a pure fraction of dx means it scales down
  // naturally with the connector itself: two elements close together get a
  // gentle, almost-straight line, while distant ones (editor -> visualizer) still
  // get the full flowing S, because their own dx is large enough to produce it.
  return drawMidpointS(start, end, offset);
}

// concurrent connector index se ek alternating vertical offset banata hai: 0, +16, -16, +32, -32...
function laneOffset(index) {
  if (index <= 0) return 0;
  const step = Math.ceil(index / 2) * 16;
  return index % 2 === 1 ? step : -step;
}
const centerOf = (el) => {
  // el.isConnected check zaroori hai: diamond/loop-node jaise ephemeral nodes apna holdMs
  // khatam hone par unmount ho jaate hain, lekin JS mein purana DOM reference (fromEl/toEl)
  // tab bhi zinda rehta hai. Ek DETACHED element pe getBoundingClientRect() error nahi deta —
  // chup-chaap ek all-zero rect ({top:0,left:0,width:0,height:0}) return karta hai. Pehle
  // isi zero-rect ko "valid point (0,0)" maan liya jaata tha, isliye jab condition/loop node
  // beech-animation mein hi unmount ho jaata (font-load ya rect-stability retries ki wajah se
  // connector ka asli draw start hi late hua ho, holdMs ke bahut kareeb khatam hote hue), toh
  // connector ka end-point ek hi frame mein screen ke top-left corner ki taraf "teleport" kar
  // jaata — yahi loop/conditional connectors ka glitch tha (declare/operation isse isliye bache
  // rehte hain kyunki unke targets — variable boxes / core — connector khatam hone tak kabhi
  // unmount nahi hote). Ab detached node ko explicitly "invalid" maan ke null return karte hain.
  if (!el || !el.isConnected) return null;
  const r = el.getBoundingClientRect();
  return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
};

// centerOf jaisa hi (isConnected check same), lekin box ke geometric CENTER ki jagah
// `towardPt` ki taraf uske RECTANGLE BOUNDARY ka intersection point deta hai. Root cause
// yeh tha: spawnDrawConnector/tickDeclareConnectors dono hi curve ko seedha centerOf(toEl)
// (aur centerOf(fromEl)) tak khींchte the — chhote var-box pe farq mushkil se dikhta tha,
// lekin diamond/loop-node jaise BADE, centered-text boxes pe line seedha "i = 2" jaisे text
// ke beech se cut-through hoke jaati thi (for-loop + if/elif dono is wajah se glitchy dikhte
// the). Ab line box ke andar ghusne ki jagah uski edge par hi rukti hai.
const edgeOf = (el, towardPt) => {
  if (!el || !el.isConnected || !towardPt) return null;
  const r = el.getBoundingClientRect();
  const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
  if (r.width === 0 && r.height === 0) return { x: cx, y: cy };
  const dx = towardPt.x - cx, dy = towardPt.y - cy;
  if (dx === 0 && dy === 0) return { x: cx, y: cy };
  const halfW = r.width / 2, halfH = r.height / 2;
  // ov-core jaise fully-round elements (border-radius:50%) ke liye rectangle-corner
  // formula galat hai: diagonal directions mein woh bounding SQUARE ke corner tak
  // point deta hai, jo actual circle ke boundary se bahar hota hai — isliye connector
  // line circle ko chhue bina hi thodi "dur" ruk jaati thi. Circular elements ke liye
  // ellipse-boundary intersection use karo (halfW===halfH ho toh yeh circle hi ban jaata hai).
  const style = typeof window !== 'undefined' ? window.getComputedStyle(el) : null;
  const isCircular = !!(el?.classList?.contains('ov-core') || el?.classList?.contains('ov-selected-op') || (style && (style.borderRadius === '50%' || style.borderTopLeftRadius === '50%')));
  if (isCircular) {
    const t = 1 / Math.sqrt((dx / halfW) ** 2 + (dy / halfH) ** 2);
    const scale = Math.min(t, 1);
    return { x: cx + dx * scale, y: cy + dy * scale };
  }
  // The visible IF/ELIF diamond is a square rotated 45deg inside .ov-diamond.
  // getBoundingClientRect() sees the unrotated 89x89 wrapper, but the actual
  // diamond boundary is the rotated square (a much larger 126px bounding box).
  // Using the wrapper rectangle therefore makes the connector stop INSIDE the
  // diamond. For a 45deg square, the boundary is |dx| + |dy| = halfDiagonal.
  if (el?.classList?.contains('ov-diamond')) {
    const halfDiagonal = Math.min(r.width, r.height) * Math.SQRT1_2;
    const sum = Math.abs(dx) + Math.abs(dy);
    if (sum > 0) {
      const scale = Math.min(halfDiagonal / sum, 1);
      return { x: cx + dx * scale, y: cy + dy * scale };
    }
  }
  const scaleX = dx !== 0 ? halfW / Math.abs(dx) : Infinity;
  const scaleY = dy !== 0 ? halfH / Math.abs(dy) : Infinity;
  // scale ko 1 se aage kabhi mat jaane do — warna (towardPt khud rect ke andar ho toh)
  // edge point uske bhi aage overshoot kar jaayega
  const scale = Math.min(scaleX, scaleY, 1);
  return { x: cx + dx * scale, y: cy + dy * scale };
};

const DRAW_MS = 260, FADE_MS = 150;      // declare/operation/print connector timing (fast) — tightened for snappier reaction
const OPERAND_GAP_MS = 200;              // operation mein pehla operand connector, phir (itni der baad) doosra — "pehle yeh, phir woh" ka halka sa sequence feel
const FLY_MS = 0.44;                     // box ka fly-to-permanent-position transition (seconds) — DRAW_MS/FADE_MS jitna hi tight, taaki
                                          // connector ka disappear aur box ka fly ek saath khatam ho, "lingering" feel na aaye
const SPAWN_CONNECTOR_DELAY = 90;        // box materialize hone ke thodi der baad hi connector uss tak draw hota hai (center mein rehte hue)
const SPAWN_MS = SPAWN_CONNECTOR_DELAY + DRAW_MS + FADE_MS + 70; // naya variable center mein "materialize" + connector poora reach hone tak rukta hai, TAB fly karta hai apni slot tak

// ---- Function-call execution frame (BASE) ----
// Frame CALL pe banta hai (def pe nahi). Phases: args -> params -> body -> return.
const CALL_ARGS_MS = 380;                  // argument ports lit, parameters abhi khaali
const CALL_PARAMS_MS = 420;                // arguments -> parameters wire flow + params fill
const CALL_INTRO_MS = CALL_ARGS_MS + CALL_PARAMS_MS; // body iske baad shuru hoti hai
const CALL_RETURN_MS = 800;                // return value port pe dikhne ka time, phir frame hat jaata hai
const CALL_PHASE_ORDER = { args: 0, params: 1, body: 2, return: 3 };
// Recorded argument value -> Python source literal (Call Stack replay ke liye). undefined = convert nahi ho sakta.
function toPyLiteral(v) {
  if (v === null) return 'None';
  if (v === undefined) return undefined;
  if (typeof v === 'boolean') return v ? 'True' : 'False';
  if (typeof v === 'number') return Number.isFinite(v) ? String(v) : undefined;
  if (typeof v === 'string') return JSON.stringify(v);
  if (Array.isArray(v)) {
    const parts = v.map(toPyLiteral);
    return parts.some((x) => x === undefined) ? undefined : '[' + parts.join(', ') + ']';
  }
  if (typeof v === 'object') {
    const parts = Object.keys(v).map((k) => { const lit = toPyLiteral(v[k]); return lit === undefined ? undefined : JSON.stringify(k) + ': ' + lit; });
    return parts.some((x) => x === undefined) ? undefined : '{' + parts.join(', ') + '}';
  }
  return undefined;
}
// Queue/dedupe signature of one execution-log entry. Includes the INVOCATION id (`__inv`) plus the call's
// arguments/depth, so two calls of the SAME function (same line, same function_name) never collapse into one.
const entrySig = (e) => JSON.stringify({
  line: e?.line,
  output: e?.output,
  variables: e?.variables,
  call_event: e?.call_event,
  function_name: e?.function_name,
  iteration: e?.iteration,
  inv: e?.__inv ?? 0,
  args: e?.arguments,
  params: e?.parameters,
  depth: e?.call_depth,
});

function fmtCallValue(v) {
  if (v === undefined) return '\u2014';
  if (v === null) return 'None';
  if (v === true) return 'True';
  if (v === false) return 'False';
  return String(v);
}

// "x = add(a, b + 1)" se add ke arguments ke source-text nikaalta hai (top-level commas pe split)
function extractCallArgTexts(lineText, fnName) {
  if (!lineText || !fnName) return [];
  const m = new RegExp(`\\b${fnName}\\s*\\(`).exec(lineText);
  if (!m) return [];
  let depth = 1, i = m.index + m[0].length, cur = '';
  const out = [];
  for (; i < lineText.length; i++) {
    const ch = lineText[i];
    if (ch === '(' || ch === '[' || ch === '{') depth++;
    else if (ch === ')' || ch === ']' || ch === '}') { depth--; if (depth === 0) break; }
    if (ch === ',' && depth === 1) { out.push(cur.trim()); cur = ''; } else cur += ch;
  }
  if (cur.trim()) out.push(cur.trim());
  return out;
}

// backend ke entry.arguments / entry.parameters (object ya array, dono handle) -> port rows
function buildCallFrameRows(entry, callerLineText) {
  const args = entry.arguments, params = entry.parameters;
  const argIsObj = args && typeof args === 'object' && !Array.isArray(args);
  const paramIsObj = params && typeof params === 'object' && !Array.isArray(params);
  const argVals = Array.isArray(args) ? args : (argIsObj ? Object.values(args) : []);
  let paramNames = Array.isArray(params) ? params.map(String) : (paramIsObj ? Object.keys(params) : []);
  if (!paramNames.length && argIsObj) paramNames = Object.keys(args);
  const texts = extractCallArgTexts(callerLineText, entry.function_name);
  const n = Math.max(paramNames.length, argVals.length);
  const rows = [];
  for (let i = 0; i < n; i++) {
    const param = paramNames[i] ?? `p${i + 1}`;
    const argValue = argIsObj && param in args ? args[param] : argVals[i];
    const paramValue = paramIsObj && param in params ? params[param] : argValue;
    rows.push({ param, argText: texts[i] ?? '', argValue, paramValue });
  }
  return rows;
}

// CS-2: activeCallStack frames only carry raw `parameters`/`arguments` (object ya array,
// dono handle — same normalizing shape jo buildCallFrameRows upar karta hai), yeh unhe
// "a=1, b=2" jaisi ek chhoti readable string mein fold karta hai for the CALL STACK panel.
function formatCallStackArgs(frame) {
  const params = frame?.parameters, args = frame?.arguments;
  const paramIsObj = params && typeof params === 'object' && !Array.isArray(params);
  const argIsObj = args && typeof args === 'object' && !Array.isArray(args);
  let names = Array.isArray(params) ? params.map(String) : (paramIsObj ? Object.keys(params) : []);
  const values = Array.isArray(args) ? args : (argIsObj ? Object.values(args) : []);
  if (!names.length && argIsObj) names = Object.keys(args);
  const n = Math.max(names.length, values.length);
  if (!n) return '';
  const parts = [];
  for (let i = 0; i < n; i++) {
    const name = names[i] ?? `p${i + 1}`;
    const val = argIsObj && name in args ? args[name] : values[i];
    parts.push(val !== undefined && val !== null ? `${name}=${val}` : name);
  }
  return parts.join(', ');
}

// 6 categories ke liye alag-alag connector identity colors — sabhi ab drawn SVG connectors use
// karte hain (declare/operation/print jaisa hi), same color diamond/loop-node ke border pe bhi jaata hai
const CONNECTOR_COLORS = {
  declare: '#5be9ff',   // cyan
  operation: '#ffb454', // amber
  print: '#b98bff',     // violet
  ifelse: '#ff8fd0',    // pink
  for: '#ffa94d',       // orange
  while: '#74c0fc',     // sky blue
  // function call-stack ke liye reserve kiye — connector animation abhi baaki hai
  // (data/steps ready hain, `call_event`/`scope`/`call_depth` se), color yahan already
  // decide kar diya taaki jab animation add ho toh isi palette se match ho
  call: '#5eead4',      // teal — caller se function-frame tak jaane waale connector ke liye
  funcreturn: '#f472b6', // rose — return value ke wapas caller tak jaane waale connector ke liye
};

const COND_EVAL_MS = 300;                // diamond "sochne" wala pause — condition dikhti hai, result abhi decide nahi hua
const COND_HOLD_MS = 450;                // result flash hone ke baad taken-branch glow kitni der dikhti hai, agli line se pehle (DRAW_MS+FADE_MS=410 se zyada rakha, warna backward if/elif step pe diamond time se pehle unmount ho jaata hai)
// elif ka eval pause: connector (DRAW_MS=260) ko diamond tak PAHUNCHNE ka poora time + chhota buffer (fresh-mounted diamond
// ke layout/rAF wait ke liye) milna chahiye, uske BAAD hi result flash (green/red) — pehle yeh `if` jaisa 300ms tha, jisme elif
// ka connector (jo diamond mount hone ke baad hi shuru hota hai) abhi raaste mein hota aur flash pehle hi aa jaata. `if` unchanged.
const COND_ELIF_EVAL_MS = DRAW_MS + 170;  // = 430ms; connector 260ms pe pahunchta hai, ~170ms ka sochne wala pause uske baad
const COND_ELSE_MS = 490;                // else: ka koi condition nahi hota — chhota fallback flash hi kaafi hai (diamond ka unmount ab isi ke exact barabar time pe hota hai, jo DRAW_MS+FADE_MS=410 se zyada hona chahiye, isliye 490 rakha)

const LOOP_PULSE_MS = 450;               // lap-completion pulse (track ke around glow-dot ka ek chakkar) ki duration
const LOOP_EXIT_MS = 380;                // loop khatam hone waali AKHRI header-hit pe track ka "exit" flash + fade

// ---- terminal sizing (VS Code-style manual resize) ----
const CARET_WIDTH = 1.5;                 // custom caret ki thickness (px) — native default bar se thoda mota
const CARET_HEIGHT = 16;                 // caret ki normal height (px) — font-size ke aas-paas, poori line-height box jitni lambi nahi
const CARET_LETTER_GAP = 1;              // caret aur agle letter ke beech chhota sa gap (px)
const TERMINAL_DEFAULT_H = 172;          // terminal ka default (aur reset pe wapas aane wala) size — LATEST banner ke liye thoda extra room
const TERMINAL_MIN_H = 90;               // drag se yeh se chhota nahi ho sakta
const TERMINAL_MAX_H = 480;              // drag se yeh se bada nahi ho sakta

// false = for/while/if/elif/else ke visuals SIRF tab dikhte hain jab wo line actually execute ho
// (playback / step). true karne par purana behaviour wapas aata hai: code type/load hote hi
// LAST loop/condition header ka "READY preview" canvas pe dikh jaata hai, bina execute hue.
const SHOW_HEADER_PREVIEW = false;

/* ============================================================
   MAIN APP
   ============================================================ */
export default function App() {
  const [code, setCode] = useState(() => {
    try {
      if (typeof window === 'undefined') return 'a = 10\nb = 5\nc = a + b';
      const saved = JSON.parse(sessionStorage.getItem(REFRESH_STATE_KEY) || 'null');
      return typeof saved?.code === 'string' ? saved.code : 'a = 10\nb = 5\nc = a + b';
    } catch { return 'a = 10\nb = 5\nc = a + b'; }
  });
  const [executionLog, setExecutionLog] = useState(() => {
    try {
      if (typeof window === 'undefined') return [];
      const saved = JSON.parse(sessionStorage.getItem(REFRESH_STATE_KEY) || 'null');
      return Array.isArray(saved?.executionLog) ? saved.executionLog : [];
    } catch { return []; }
  });
  const [cursorLine, setCursorLine] = useState(1);   // hazard symbols is line pe hide rehte hain (abhi edit ho rahi hai)
  const [cursorCol, setCursorCol] = useState(0);      // custom caret ki horizontal position ke liye
  const [hazardPopup, setHazardPopup] = useState(null); // { line, type } — kaunsa popup khula hai
  const abortRef = useRef(null);

  const [activeLine, setActiveLine] = useState(null);
  const [revealedVars, setRevealedVars] = useState({});
  const [varOrder, setVarOrder] = useState([]);
  const [spawningVar, setSpawningVar] = useState(null); // { name, value } — abhi center mein "materialize" ho raha naya variable, fly hone se pehle
  // x = fn(...) ke liye WAITING boxes: { name: count | 'failed' }. Value tabhi aati hai jab return connector poora ho.
  const [pendingVars, setPendingVars] = useState({});
  const pendingVarsRef = useRef({});
  function applyPending(next) { pendingVarsRef.current = next; setPendingVars(next); }
  function markPending(name) { applyPending(pendingAdd(pendingVarsRef.current, name)); }
  const knownVarsRef = useRef(new Set()); // kaunse variable naam pehle hi ek baar "create" ho chuke hain — dobara assign hone pe sirf value update (crossfade), spawn+fly nahi
  const [activeOp, setActiveOp] = useState(null);
  const [activeCondition, setActiveCondition] = useState(null); // { blockType, text, result, resolved } — if/elif/else diamond ke liye
  const [activeLoop, setActiveLoop] = useState(null); // runtime loop state — actual execution/pulse
  const [loopPreview, setLoopPreview] = useState(null); // typed loop header; visible before body execution, no pulse
  // Reset dabane par loop node ko normal (smooth) ki jagah FAST fade-out chahiye; baaki jagah normal exit.
  const [loopFastExit, setLoopFastExit] = useState(false);
  const [conditionPreview, setConditionPreview] = useState(null); // typed if/elif/else header; visible before body execution, unresolved diamond
  // active function call-stack — [{ name, depth, parameters, arguments }, ...] outermost->innermost.
  // Abhi sirf INSTANT push/pop hai (koi connector/motion nahi) — jab call/return animation
  // design ho jaaye, isi state ko woh drive karega (jaise activeLoop pulse ko drive karta hai).
  const [activeCallStack, setActiveCallStack] = useState([]);
  // CS-4.2: bumped every time activeCallStack actually changes (a push OR a pop) — used purely as
  // a React `key` on the flash-ring element (see CS-4.1/CS-4.2 render below) so that element
  // remounts and its CSS animation restarts fresh on every single stack change, even if a previous
  // flash from a moment ago hasn't finished fading yet (rapid nested calls/returns).
  const [callStackChangeKey, setCallStackChangeKey] = useState(0);
  // Function calls automatically record hote hain (koi REC ON/OFF toggle nahi) — har invocation
  // execution ke dauraan apne aap `recordedCalls` mein order ke saath add hota hai.
  // CS-5.2: the recorded function-execution flow — [{ order, name }, ...] in the exact sequence
  // invocations occurred during the run, so the full call flow can be reconstructed
  // afterwards. `recordedCallsRef` mirrors the state for the same reason as the ref above; the
  // order counter is separate from `depth`/array length so it keeps climbing even across pushes
  // AND pops (a true "Nth invocation overall" count, not a stack position).
  const [recordedCalls, setRecordedCalls] = useState([]);
  const recordedCallsRef = useRef([]);
  const recordOrderRef = useRef(0);
  // Call Stack replay: true jab tak canvas pe kisi recorded invocation ka FRESH replay chal/ruka hua hai.
  // Replay history mein nayi entries add nahi karta (Call Stack sirf asli run ki history rakhta hai).
  const replayActiveRef = useRef(false);
  const replayRequestRef = useRef(0);
  // replay khatam hone ke baad editor highlighter jis line pe jaana chahiye (agli invocation ka call-site) — bina koi visualisation chalaye.
  const replayNextLineRef = useRef(null);
  // true = Call Stack ke function-range (violet) highlight ko editor se hata do (replay khatam / tab band hone ke baad)
  const [snapHighlightOff, setSnapHighlightOff] = useState(false);
  const [replayNotice, setReplayNotice] = useState(null);
  // CS-5.3: once a run finishes, the CALL STACK pane switches into a static "recorded flow"
  // view built from `recordedCalls` (see below). This tracks which of those recorded
  // invocations the user has clicked to inspect — independent of `selectedCallStackIdx`,
  // which only ever applies to the LIVE call stack while something is still executing.
  const [selectedRecordedIdx, setSelectedRecordedIdx] = useState(null);
  const [hiddenCallIds, setHiddenCallIds] = useState(() => new Set()); // Call Stack panel Clear: sirf display se hide
  // Call Stack mein active function pe dobara click = uski function window band/khol (toggle).
  // Window unmount nahi hoti, sirf hide hoti hai (.ov-cf-closed) — isliye uska visual/execution
  // state (phase, rows, return value, connector refs) bilkul waisa hi rehta hai jab wapas kholo.
  const [closedFrameIds, setClosedFrameIds] = useState(() => new Set());
  // CS-1: which tab is showing in the viz pane header — 'animation' (existing view, default)
  // or 'callstack' (new, UI-skeleton-only placeholder). Pure UI state, does not touch
  // execution/animation state at all.
  const [vizTab, setVizTab] = useState('animation');
  // CS-8: Call Stack tab/pane sirf un programs ke liye hai jinme function (`def`) ho — editor mein code
  // change hote hi detect hota hai, Visualise dabane ka wait nahi. Non-function program mein tab
  // dikhta hi nahi aur pane band rehta hai.
  const hasFunction = useMemo(
    () => (code || '').split('\n').some((ln) => /^\s*(async\s+)?def\s+[A-Za-z_]\w*\s*\(/.test(ln.replace(/#.*$/, ''))),
    [code]
  );
  // User ne Call Stack manually band kiya toh true — tab tak auto-open nahi hoga jab tak Reset na ho
  // ya program non-function na ho jaaye (dono cases mein yeh false ho jaata hai).
  const callStackUserClosedRef = useRef(false);
  useEffect(() => {
    if (!hasFunction) {
      callStackUserClosedRef.current = false;
      setVizTab((t) => (t === 'callstack' ? 'animation' : t));
      return;
    }
    if (!callStackUserClosedRef.current) setVizTab('callstack');
  }, [hasFunction]);
  const activeLoopRef = useRef(null);
  useEffect(() => { activeLoopRef.current = activeLoop; }, [activeLoop]);

  // NOTE: manualMode yahan declare kiya hai (pehle line ~910 pe tha) kyunki neeche ke useEffect ke
  // dependency array [code, manualMode] render ke time hi evaluate hote hain — declaration se pehle
  // use hone par "Cannot access 'manualMode' before initialization" (TDZ) aata tha aur poori UI blank thi.
  const [manualMode, setManualMode] = useState(false); // Step Forward/Back use hua toh true — auto-play/live-typing animation tab tak gated rehta hai
  const manualModeRef = useRef(false); // persistRefreshState (stable callback) ke liye turant-fresh mirror
  manualModeRef.current = manualMode;

  // Loop headers are meaningful visuals even before their body exists. As soon as the
  // user finishes `for ...:` / `while ...:`, show the loop track/node in a static
  // READY state. The real pulse is still owned exclusively by execution events.
  useEffect(() => {
    // Once the user starts manually stepping through execution, this READY preview must
    // stop overriding the box — only the real activeLoop (driven by stepCursor) should.
    // Otherwise stepping back to 0 never clears the loop card, since this effect only
    // ever reacted to [code] and had no idea execution had reset.
    if (manualMode) {
      setLoopPreview(null);
      return;
    }
    if (!SHOW_HEADER_PREVIEW) {
      setLoopPreview(null);
      return;
    }
    const candidates = lines
      .map((raw, idx) => ({ line: idx + 1, parsed: parseLine(raw) }))
      .filter(({ parsed }) => parsed.type === 'loop');
    if (!candidates.length) {
      setLoopPreview(null);
      return;
    }
    const latest = candidates[candidates.length - 1];
    const p = latest.parsed;

    // Preview value for a `for` header just mirrors the raw iterable text, unevaluated —
    // same as the `if`/`while` preview does with its condition text. Do NOT compute a
    // guessed value here: `for x in range(2):` previously showed "x = 2", but x is never
    // actually 2 (it only ever takes 0 and 1) — that was the iteration COUNT masquerading
    // as the loop variable's value. Showing the raw iterable avoids claiming a value x
    // doesn't have.
    const previewForValue = p.kind === 'for' ? (String(p.iterable || '').trim() || '—') : null;

    setLoopPreview(p.kind === 'for'
      ? { line: latest.line, blockType: 'for', iteration: 0, loopVar: p.loopVar, loopVarValue: previewForValue, condition: null, conditionResult: null, exit: false, pulseActive: false, preview: true }
      : { line: latest.line, blockType: 'while', iteration: 0, loopVar: null, loopVarValue: null, condition: p.condition, conditionResult: null, exit: false, pulseActive: false, preview: true }
    );
  }, [code, manualMode]);

  // Same READY-before-execution idea as loopPreview, but for if/elif/else headers: as soon
  // as the user finishes typing `if ...:` / `elif ...:` / `else:`, show the diamond in an
  // unresolved (neutral) state immediately — it has no TRUE/FALSE result yet, it is simply
  // announcing "this condition exists". The real eval/resolve is still owned exclusively by
  // playEntry() once the user actually dedents out of this condition's body (see
  // loopRuntimeReady gating above), same as a loop's pulse is owned exclusively by execution.
  useEffect(() => {
    // Same fix as loopPreview above: stop this preview from overriding once manual
    // stepping has started, so step-back-to-0 actually clears the diamond.
    if (manualMode) {
      setConditionPreview(null);
      return;
    }
    if (!SHOW_HEADER_PREVIEW) {
      setConditionPreview(null);
      return;
    }
    const candidates = lines
      .map((raw, idx) => ({ line: idx + 1, parsed: parseLine(raw) }))
      .filter(({ parsed }) => parsed.type === 'condition' && parsed.kind !== 'case');
    if (!candidates.length) {
      setConditionPreview(null);
      return;
    }
    const latest = candidates[candidates.length - 1];
    const p = latest.parsed;
    setConditionPreview({
      blockType: p.kind,
      text: p.condition ?? null,
      result: null,
      resolved: false,
      scopeId: `L${latest.line}`,
      preview: true,
      ...(p.kind === 'match' ? { cases: getSwitchCases(lines, latest.line).cases, matchedLine: null } : {}),
    });
  }, [code, manualMode]);

  const activeCallStackRef = useRef([]);
  useEffect(() => { activeCallStackRef.current = activeCallStack; }, [activeCallStack]);


  // CS-4.2: fire the stack-change flash on every activeCallStack push/pop. A ref (not state)
  // remembers whether this is the very first render so the indicator doesn't flash once on
  // initial mount (there's no real "change" yet — array identity always differs from the
  // previous render's on first run). Every subsequent identity change of activeCallStack IS a
  // real push or pop (see call_event bookkeeping above — that's the only place it's ever
  // reassigned), so this effect fires exactly on those events, independent of callStackAutoFollow.
  const isFirstCallStackRenderRef = useRef(true);
  useEffect(() => {
    if (isFirstCallStackRenderRef.current) { isFirstCallStackRenderRef.current = false; return; }
    setCallStackChangeKey((k) => k + 1);
  }, [activeCallStack]);

  // Function execution frame (canvas pe dikhne wala box) — activeCallStack se alag rakha hai taaki
  // purana CALL STACK panel jaisa hai waisa hi rahe. BASE: sirf innermost/top frame render hota hai.
  // frame = { id, name, rows:[{param,argText,argValue,paramValue}], phase, returnValue, hasReturn }
  const [callFrame, setCallFrame] = useState(null);
  const [callSnapshots, setCallSnapshots] = useState([]);
  // CS-3.3: mirror of callFrameStackRef as REACT STATE — `callFrame` only ever holds the
  // innermost/current invocation (BASE behaviour, unchanged), but selecting an older Call Stack
  // entry needs access to every still-on-stack invocation's frame, not just the top one. Kept in
  // sync at every point that mutates callFrameStackRef (reset/patch/pop/push below).
  const [callFrameStack, setCallFrameStack] = useState([]);
  const callFrameStackRef = useRef([]);
  const callFrameSeqRef = useRef(0);
  const callFramePrintRef = useRef(null);
  const callFrameReturnRef = useRef(null);
  // CS-6.4: one DOM node per rendered recorded-call list row (keyed by its array index, same
  // index selectedRecordedIdx uses), so a selection made via Prev/Next — which doesn't involve
  // clicking inside the list at all — can still scroll that row into view. Without this the list
  // and the function frame could silently drift out of sync visually: the frame updates, but the
  // list's `.selected` highlight scrolls off-screen with nothing telling the user which entry it
  // now belongs to.
  const recordedListItemRefs = useRef({});
  const resetCallFrame = useCallback(() => { callFrameStackRef.current = []; setCallFrame(null); setCallFrameStack([]); setClosedFrameIds(new Set()); }, []);
  const patchCallFrame = useCallback((id, patch) => {
    const stack = callFrameStackRef.current;
    const idx = stack.findIndex((f) => f.id === id);
    if (idx < 0) return;
    const cur = stack[idx];
    const next = { ...cur, ...patch };
    // phase kabhi peeche nahi jaata (jaise 'return' ke baad late 'params' timer)
    if (patch.phase && CALL_PHASE_ORDER[patch.phase] < CALL_PHASE_ORDER[cur.phase]) next.phase = cur.phase;
    const updated = stack.map((f, i) => (i === idx ? next : f));
    callFrameStackRef.current = updated;
    setCallFrameStack(updated);
    if (idx === updated.length - 1) setCallFrame(next);
  }, []);
  // Latest pin/variable state (render-time mirror) — captureCallSnapshot (stable callback) isse call ke END pe
  // "kya pinned tha" padh leta hai, taaki Call Stack snapshot mein pinned variable/animation restore ho sake.
  const captureCallSnapshot = useCallback((frame) => {
    if (!frame) return;
    const snapshot = { id: frame.id, name: frame.name, rows: (frame.rows || []).map((r) => ({ ...r })), returnValue: frame.returnValue, hasReturn: frame.hasReturn };
    setCallSnapshots((prev) => [...prev, snapshot].slice(-8));
    // CS-5.3: this invocation was logged at call-time (CS-5.2) with just its order/name — the
    // full state (rows/return value) only exists now that it has actually finished running.
    // Find that same invocation in the recording (matched by frame id, assigned once when the
    // call started) and fill it in, so the recorded flow can later show exactly what this
    // specific call's frame looked like, not just that it happened.
    if (recordedCallsRef.current.some((rec) => rec.id === frame.id)) {
      const patched = recordedCallsRef.current.map((rec) => (rec.id === frame.id
        ? { ...rec, state: 'returned', rows: snapshot.rows, returnValue: snapshot.returnValue, hasReturn: snapshot.hasReturn }
        : rec));
      recordedCallsRef.current = patched;
      setRecordedCalls(patched);
    }
  }, []);

  const popCallFrame = useCallback((id) => {
    const current = callFrameStackRef.current.find((f) => f.id === id);
    if (current) captureCallSnapshot(current);
    const updated = callFrameStackRef.current.filter((f) => f.id !== id);
    callFrameStackRef.current = updated;
    setCallFrameStack(updated);
    setCallFrame(updated.length ? updated[updated.length - 1] : null);
  }, [captureCallSnapshot]);

  /* ============================================================
     ANIMATION PRIORITY / PIN SYSTEM — activeOp, activeCondition aur
     activeLoop teeno kabhi-kabhi ek saath truthy ho sakte hain (jaise
     for-loop ke andar chal rahi ek arithmetic operation). Overlap na ho,
     isliye in teeno mein se sirf EK "center" (large, full detail) mein
     rehta hai, baaki "side" lane mein chhote stack ho jaate hain.
     Default priority: jo currently chal raha statement hai (op/condition)
     wahi center; loop sirf tab center jab koi op/condition chal na raha ho.
     User side-lane ke kisi item pe click karke usko manually "pin" bhi
     kar sakta hai — pin priority ko override karta hai.
     ============================================================ */
  const [pinnedSlot, setPinnedSlot] = useState(null); // selected animation: variable | op | condition | loop | null
  const [pinnedSnapshot, setPinnedSnapshot] = useState(null); // frozen visual copy — survives after the live animation ends
  const activeConditionRef = useRef(null);

  useEffect(() => {
    activeConditionRef.current = activeCondition;
  }, [activeCondition]);

  // Selection is deliberately persistent. There is NO automatic release anymore.
  // The selected animation stays in the centre until the user clicks that centre item
  // again or presses Release Focus/Unpin. This is the stable-attention model.
  const pinSlot = (key, snapshot = null) => {
    if (pinnedSlot === key) {
      releasePinnedAnimation();
      return;
    }
    setPinnedSlot(key);
    setPinnedSnapshot(snapshot ? { ...snapshot } : null);
  };
  const releasePinnedAnimation = () => {
    setPinnedSlot(null);
    setPinnedSnapshot(null);
  };

  // FIX (if/elif/else pinned-to-centre): pehle centre wala condition sirf click-time ka frozen
  // snapshot dikhata tha, isliye diamond ka spawn -> eval -> TRUE/FALSE result flash (aur naye
  // if/elif/else) kabhi dikhte hi nahi the. Ab jab tak condition pinned hai, snapshot har live
  // activeCondition change ke saath update hota hai (loop jaisa hi live-first behaviour), aur
  // live animation khatam hone ke baad last state hi centre mein freeze rehti hai.
  useEffect(() => {
    if (pinnedSlot === 'condition' && activeCondition) {
      setPinnedSnapshot({ ...activeCondition });
    }
  }, [pinnedSlot, activeCondition]);

  const presentSlots = useMemo(() => ({
    op: !!activeOp, condition: !!activeCondition, loop: !!activeLoop,
  }), [activeOp, activeCondition, activeLoop]);

  // Without a manual selection, only the meaningful structural components occupy the
  // left/right panel. Atomic operations use the centre temporarily. Once anything is
  // selected, that frozen component owns the centre indefinitely.
  const centerSlotKey = pinnedSlot || 'op';

  // CODE mein agar sirf EK hi kism ka animated component hai (sirf loop, ya sirf operator, ya sirf
  // condition/switch) toh woh left/right quarter mein nahi, default CENTRE mein rehta hai. Do ya zyada
  // kism ho (jaise loop + if) toh purana 25% | 50% | 25% layout. Code se nikalte hain (live state se nahi)
  // taaki beech mein component idhar-udhar na hile.
  const soloSlot = useMemo(() => {
    const kinds = new Set();
    String(code || '').split('\n').forEach((raw) => {
      const t = parseLine(raw).type;
      if (t === 'loop') kinds.add('loop');
      else if (t === 'condition') kinds.add('condition');
      else if (t === 'operation' || t === 'compound') kinds.add('op');
    });
    return kinds.size === 1 ? [...kinds][0] : null;
  }, [code]);
  const pinnedCondition = pinnedSlot === 'condition' ? (activeCondition || pinnedSnapshot) : null; // live-first, snapshot fallback

  const sideSlotStyle = (key) => {
    // BASE MODE: immutable 25% | 50% | 25% sections. Nothing moves just because
    // execution changes. LOOP owns the left quarter, OP owns the middle half,
    // CONDITION owns the right quarter.
    //
    // SELECTED MODE: the selected component moves into the centre. The component
    // that was previously in the centre (OP) must then move into the *vacated
    // section*, while the untouched component keeps its original section. This
    // creates a clean spatial swap instead of leaving an empty hole.
    const Y = 'var(--stage-y, 40%)';
    const LEFT = 'var(--slot-left, 12.5%)';
    const CENTER = '50%';
    const RIGHT = 'var(--slot-right, 87.5%)';

    // pinned VARIABLE doesn't own a slot (it docks below the centre column), so the three
    // structural components stay in their normal sections — pehle yeh sab CENTER pe stack ho jaate the
    if (!pinnedSlot || pinnedSlot === 'variable') {
      if (soloSlot === key) return { left: CENTER, top: Y }; // code mein sirf yahi ek component hai -> centre
      if (key === 'loop') return { left: LEFT, top: Y };
      if (key === 'condition') return { left: RIGHT, top: Y };
      if (key === 'op') return { left: CENTER, top: Y };
      return { left: CENTER, top: Y };
    }

    if (pinnedSlot === 'loop') {
      if (key === 'loop') return { left: CENTER, top: Y };
      if (key === 'op') return { left: LEFT, top: Y };
      if (key === 'condition') return { left: RIGHT, top: Y };
    }

    if (pinnedSlot === 'condition') {
      if (key === 'loop') return { left: LEFT, top: Y };
      if (key === 'op') return { left: RIGHT, top: Y };
      if (key === 'condition') return { left: CENTER, top: Y };
    }

    // OP is selected: it already occupies the centre, so loop/condition simply
    // remain in their original side sections.
    if (pinnedSlot === 'op') {
      if (key === 'loop') return { left: LEFT, top: Y };
      if (key === 'op') return { left: CENTER, top: Y };
      if (key === 'condition') return { left: RIGHT, top: Y };
    }

    return { left: CENTER, top: Y };
  };

  // sirf header-hit pe hi badhta hai — pulseKey ab isi se milta hai, backend ke entry.iteration
  // values pe depend nahi karta (woh repeat/same-rehne ki wajah se circle remount hi nahi hota tha)
  const loopPulseCounterRef = useRef(0);
  // SMIL <animateMotion> ka clock document-timeline-relative hota hai, element-mount-relative nahi —
  // sirf `key` se remount karna reliably restart nahi karta (kayi browsers seedha frozen end-frame pe
  // snap kar dete hain). isliye har naye pulse pe .beginElement() se explicitly restart karte hain.
  const loopDotAnimRef = useRef(null);
  useEffect(() => {
    if (activeLoop?.pulseKey) {
      try { loopDotAnimRef.current?.beginElement?.(); } catch (e) { /* SMIL unsupported — key-remount hi fallback rahega */ }
    }
  }, [activeLoop?.pulseKey]);
  const [tempOrder, setTempOrder] = useState([]);   // compound expression ke intermediate sub-results (jaise x+y ka result, c*(...) chalu hone se pehle)
  const [tempValues, setTempValues] = useState({});
  const tempRefs = useRef({});
  const litRefs = useRef({ A: null, B: null }); // literal CONST boxes (opA / opB)

  // NON-OVERLAP LAYOUT: var-row (flex-wrap, top:14px) kitni bhi rows mein wrap ho sakti hai, aur
  // slot row (loop | op | condition) pehle fixed 40% pe thi — isliye short/crowded canvas mein
  // dono ek dusre ke upar aa jaate the. Ab var-row (aur temp markers) ki measured height se
  // slot row ka Y (--stage-y) neeche push hota hai; roomy canvas mein wahi purana 40% rehta hai.
  const [varRowEl, setVarRowEl] = useState(null);
  const [varRowH, setVarRowH] = useState(0);
  useLayoutEffect(() => {
    if (!varRowEl) return undefined;
    const measure = () => setVarRowH((prev) => (prev === varRowEl.offsetHeight ? prev : varRowEl.offsetHeight));
    measure();
    if (typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(measure);
    ro.observe(varRowEl);
    return () => ro.disconnect();
  }, [varRowEl]);
  // 14 = var-row top offset, 12 = gap, 63 = half of the 126px-tall loop/diamond wrap, 44 = temp-marker row + gap
  const stageY = `max(40%, ${14 + varRowH + 12 + 63 + (tempOrder.length > 0 ? 44 : 0)}px)`;
  const [stepCursor, setStepCursor] = useState(0);     // manual mode mein "ab tak kitne global steps apply ho chuke hain"
  const stepCursorRef = useRef(0);
  const manualStepGenRef = useRef(0);
  useEffect(() => { stepCursorRef.current = stepCursor; }, [stepCursor]);
  const commitStepCursor = (next) => {
    const value = typeof next === 'function' ? next(stepCursorRef.current) : next;
    stepCursorRef.current = value;
    setStepCursor(value);
  };
  const stepBusyRef = useRef(false);                    // ek step ki animation chalte waqt dusra click ignore karo
  // Pause/Play: auto-play (Visualise) ya live-typing queue ke beech "agli line" shuru hone se
  // pehle roka ja sakta hai. Currently chal rahi line ki animation (connectors/reveal) ko poora
  // hone dete hain — sirf ENTRY-boundary pe hold karte hain, taaki koi bhi cheez mid-stroke atki
  // hui na dikhe. isPausedRef step()-closures ke andar turant-fresh value padhne ke liye hai
  // (state stale ho sakti hai un closures ke andar jo bahut pehle bane the).
  // ANIMATION SPEED — global multiplier (0.25x - 3x). 1 = normal, >1 = faster (delays shrink),
  // <1 = slower (delays stretch). speedRef existing timer/schedule callbacks ke andar turant-fresh
  // value padhne ke liye hai (state stale closures mein purani reh sakti hai).
  const [animSpeed, setAnimSpeed] = useState(1);
  const speedRef = useRef(1);
  useEffect(() => { speedRef.current = animSpeed; }, [animSpeed]);
  // SPEED MODE: 'global' = ek hi slider sab kuch control karta hai (jo upar hai).
  // 'scope' = global ab bhi DEFAULT/fallback rehta hai, par kisi loop/condition ko individually
  // override kiya ja sakta hai (baaki sab uss waqt bhi global speed pe hi chalta rehta hai).
  const [speedMode, setSpeedMode] = useState('global'); // 'global' | 'scope'
  const speedModeRef = useRef('global');
  useEffect(() => { speedModeRef.current = speedMode; }, [speedMode]);
  const [scopeSpeeds, setScopeSpeeds] = useState({}); // scopeId -> multiplier (sirf overridden scopes yahan hain)
  const scopeSpeedsRef = useRef({});
  useEffect(() => { scopeSpeedsRef.current = scopeSpeeds; }, [scopeSpeeds]);
  // abhi kaunsi line animate ho rahi hai — scope-resolution ke liye zaroori hai ki yeh turant-fresh
  // ho (ref), isliye setActiveLine ke saath-saath yeh bhi seedha yahin se set hota hai
  const activeLineRef = useRef(null);
  const markActiveLine = useCallback((line) => { activeLineRef.current = line; setActiveLine(line); }, []);
  // current active line ke innermost-se-outermost scopes check karke sabse pehla overridden
  // multiplier istemal karta hai; kuch bhi override na mile toh global speed pe fallback
  const effectiveSpeed = useCallback(() => {
    if (speedModeRef.current === 'scope') {
      const line = activeLineRef.current;
      const ids = line != null ? (scopeInfoRef.current.scopeOfLine[line] || []) : [];
      for (let i = ids.length - 1; i >= 0; i--) {
        const v = scopeSpeedsRef.current[ids[i]];
        if (v != null) return v;
      }
    }
    return speedRef.current;
  }, []);
  // har animation-delay/duration isi se guzarni chahiye — taaki ek hi slider (ya scope override)
  // se saari setTimeout delays (ms) aur framer-motion durations (seconds) proportionally scale ho jaayein
  const scaleMs = useCallback((ms) => Math.max(1, Math.round(ms / effectiveSpeed())), [effectiveSpeed]);
  const scaleSec = useCallback((s) => s / effectiveSpeed(), [effectiveSpeed]);
  const [isPaused, setIsPaused] = useState(false);
  // jab koi animation chal hi nahi raha (canPause false), tab bhi button ko dabaye rakhne par
  // ek MOMENTARY "▶ Play" look dikhana hai — sirf press-feedback ke liye, asli state kabhi nahi
  // badalti. Mouse/touch release hote hi wapas "⏸ Pause" dikh jaata hai.
  const [pressPreview, setPressPreview] = useState(false);
  const isPausedRef = useRef(false);
  useEffect(() => { isPausedRef.current = isPaused; }, [isPaused]);
  // isAnimating: true sirf jab tak koi playback (movie replay ya live-typing queue-drain) actually
  // chal rahi hai. Pause button ko isi se gate karte hain — warna jab screen pe koi animation hi
  // nahi ho rahi, tab bhi button dabne par Pause<->Play flip ho jaata tha (kuch bhi freeze nahi
  // hone ke bawajood), jo confusing tha.
  const [isAnimating, setIsAnimating] = useState(false);
  const isAnimatingRef = useRef(false);
  const setAnimating = (v) => { if (v) cancelPanelFade(); isAnimatingRef.current = v; setIsAnimating(v); };

  // CS-5.3: a fresh run starting (isAnimating flips true again) means any previously-selected
  // recorded call belongs to a flow that's about to be superseded — clear it so a finished
  // run always starts its recorded-flow view unselected, rather than showing a stale pick
  // from an earlier run once this one finishes too.
  useEffect(() => {
    if (isAnimating && !replayActiveRef.current) setSelectedRecordedIdx(null);
  }, [isAnimating]);
  const [consoleLines, setConsoleLines] = useState([]);
  // consoleLines ka hamesha-up-to-date mirror — playback ke andar (setTimeout chain) terminal
  // expand/collapse ka faisla lete waqt state closure stale ho sakta hai, isliye yeh ref use karte hain
  const consoleLinesRef = useRef([]);
  // terminal ab VS Code jaisa manually-resizable dock hai — koi content-based auto expand/collapse
  // nahi. `terminalHeight` sirf user ke drag se badalta hai; `terminalVisible` "Terminal" toolbar
  // button se poora show/hide karta hai (VS Code ke terminal-toggle jaisa).
  const [terminalHeight, setTerminalHeight] = useState(TERMINAL_DEFAULT_H);
  const terminalHeightRef = useRef(TERMINAL_DEFAULT_H);
  useEffect(() => { terminalHeightRef.current = terminalHeight; }, [terminalHeight]);
  const [terminalVisible, setTerminalVisible] = useState(true);
  // print se terminal khud-ba-khud appear hone waale logic ko (setTimeout chain ke andar) yeh
  // pata hona chahiye ki ABHI terminal khula hai ya nahi — state closure stale ho sakta hai, isliye
  // terminalHeightRef jaisa hi ek live-mirror ref
  const terminalVisibleRef = useRef(true);
  useEffect(() => { terminalVisibleRef.current = terminalVisible; }, [terminalVisible]);
  useLayoutEffect(() => {
    const measure = () => {
      const pane = vizPaneRef.current;
      if (!pane) return;
      const bc = pane.querySelector('.ov-viz-breadcrumb');
      const clip = pane.querySelector('.ov-viz-clip');
      if (!bc || !clip) return;
      const off = Math.max(0, clip.offsetTop - (bc.offsetTop + bc.offsetHeight));
      setVizBgOffset((prev) => (prev === off ? prev : off));
    };
    measure();
    window.addEventListener('resize', measure);
    return () => window.removeEventListener('resize', measure);
  }, [activeCallStack]);
  const [terminalDragging, setTerminalDragging] = useState(false);
  // `code.trim() === ''` wala effect (neeche) Reset button aur user ke khud editor khaali karne
  // (backspace se sab hata dena) — dono se equally trigger hota hai, kyunki dono sirf `code` ko ''
  // set karte hain. Lekin terminal "Terminal" toolbar button jaisa hi ek MANUAL toggle hai — sirf
  // asli Reset dabane par hi usko force-hide karna chahiye, sirf editor khaali hone par nahi (jaise
  // print() likh ke wapas delete karne se). Yeh ref sirf handleReset se true hota hai, aur effect
  // consume karte hi wapas false kar deta hai.
  const explicitResetRef = useRef(false);
  // Setting: "Preserve animation panel after visualization ends". ON (default) = run khatam hone ke baad
  // animation panel jaisa tha waisa rehta hai. OFF = replay complete hote hi sirf animation panel clear
  // hota hai (terminal + editor untouched). Ref mirror isliye ki drain-loop (setTimeout) closures stale na padhein.
  // Panel fade-out: null | 'normal' (loop jaisa 0.35s) | 'fast' (Reset, 0.15s) | 'hold' (wipe ho chuka, exit-anims settle hone tak hidden).
  // Poora canvas ek saath, loop ke fade jaisi hi curve/duration se fade hota hai; phir state wipe hoti hai.
  const [fadeMode, setFadeMode] = useState(null);
  const [resetFade, setResetFade] = useState(false); // Reset: editor text + terminal dock bhi fast fade
  const fadeTimerRef = useRef(null);
  const resetTimerRef = useRef(null);
  const fadeDur = fadeMode === 'fast' ? 0.15 : fadeMode === 'normal' ? scaleSec(0.35) : 0;
  function cancelPanelFade() {
    if (fadeTimerRef.current) { clearTimeout(fadeTimerRef.current); fadeTimerRef.current = null; }
    setFadeMode((m) => (m ? null : m));
  }
  const [preserveAnimOnEnd, setPreserveAnimOnEnd] = useState(true);
  const preserveAnimOnEndRef = useRef(true);
  preserveAnimOnEndRef.current = preserveAnimOnEnd;
  // Editor ka manual "Clear" button: true hone par code='' ka effect animation/terminal ko WIPE nahi karta
  // (sirf asli Reset karta hai). Agla non-empty code aate hi false ho jaata hai; handleReset bhi false kar deta hai.
  const editorClearPreserveRef = useRef(false);
  const [replayKey, setReplayKey] = useState(0); // bump this to manually replay the animation
  const animatedLogRef = useRef([]); // kaunse execution_log entries already animate ho chuke hain (live-typing diff ke liye)
  const executionLogRef = useRef(executionLog);
  executionLogRef.current = executionLog;
  const refreshRestoredRef = useRef(false);
  // Refresh ke baad, agar session mein isi code ka execution log saved hai, toh mount par backend se dobara visualize
  // NAHI karna — saved state jaisi thi waisi hi rehni chahiye. Yeh ref us restored code ki string rakhta hai (null = koi skip nahi).
  // Code edit hote hi (code !== restored) yeh null ho jaata hai aur normal real-time behaviour wapas aa jaata hai.
  const skipVisualizeForCodeRef = useRef(undefined);
  if (skipVisualizeForCodeRef.current === undefined) {
    let restored = null;
    try {
      const s = typeof window !== 'undefined' ? JSON.parse(sessionStorage.getItem(REFRESH_STATE_KEY) || 'null') : null;
      if (s && typeof s.code === 'string' && s.code.trim() !== '' && Array.isArray(s.executionLog) && s.executionLog.length) restored = s.code;
    } catch { restored = null; }
    skipVisualizeForCodeRef.current = restored;
  }
  // Refresh ke waqt run PAUSED tha => restore ke baad auto-start NAHI hona chahiye. Yahan restored code ki string rakhte hain
  // (null = hold nahi). Sirf Visualise ya Play (resumeFromStep) is hold ko hatate hain; code edit hone par bhi hat jaata hai.
  const holdAfterRefreshRef = useRef(null);
  // Tracks the SAME "resume position" persistRefreshState already receives everywhere
  // (drain loops call it with the starting entryIndex the moment an entry begins, then
  // with nextEntryIndex only once its holdMs has actually elapsed) — but in memory, so it
  // can be read synchronously on every render. This is what displayStepCursor below uses
  // to decide whether Play/Pause should disable: unlike animatedLogRef.current.length
  // (which grows the INSTANT an entry starts, before its animation/connector has actually
  // finished), this only advances past an entry once it is done. Without this, the LAST
  // entry in the log — e.g. an operation/compound connector still flying from the operator
  // circle into its variable box — got counted as "complete" the moment it started,
  // tripping isPlaybackComplete and disabling Play/Pause while that connector was still
  // visibly animating.
  const liveEntryIndexRef = useRef(0);
  // Refresh ke baad restore hua "entry-boundary" view (function window / call stack / loop / condition). Play dabane par
  // resumeFromStep isse wapas laga ke us entry ko dobara replay karta hai (warna call stack mein duplicate frame ban jaata).
  const boundaryViewRef = useRef(null);
  // Function window (callFrameStack), call stack, recorded calls, loop card aur condition card ka serialisable snapshot —
  // pehle yeh refresh mein persist hi nahi hote the, isliye sirf variables/terminal wapas aate the aur function window gayab ho jaati thi.
  // Manual step mein callFrameStackRef/activeCallStackRef stale ho sakte hain, isliye wahan on-screen STATE ka mirror use karte hain
  // (har render pe update) — isse Step Forward/Back mein bhi function window / call stack refresh ke baad wapas aati hai.
  const viewMirrorRef = useRef(null);
  viewMirrorRef.current = { callFrameStack, activeCallStack, recordedCalls, activeLoop, activeCondition };
  function captureLiveView() {
    if (manualModeRef.current) {
      const m = viewMirrorRef.current;
      if (!m) return null;
      return {
        callFrameStack: (m.callFrameStack || []).map((f) => ({ ...f, printMessage: null, printSeq: null })),
        activeCallStack: m.activeCallStack,
        recordedCalls: m.recordedCalls,
        activeLoop: m.activeLoop ? { ...m.activeLoop, pulseActive: false } : null,
        activeCondition: m.activeCondition,
      };
    }
    return {
      callFrameStack: callFrameStackRef.current.map((f) => ({ ...f, printMessage: null, printSeq: null })),
      activeCallStack: activeCallStackRef.current,
      recordedCalls: recordedCallsRef.current,
      activeLoop: activeLoopRef.current ? { ...activeLoopRef.current, pulseActive: false } : null,
      activeCondition: activeConditionRef.current,
    };
  }
  // saved view ko wapas state/refs mein lagata hai (restore + Play-resume dono yahi use karte hain)
  function applyViewState(v) {
    if (!v) return;
    const frames = (v.callFrameStack || []).map((f) => ({ ...f, printMessage: null, printSeq: null }));
    callFrameStackRef.current = frames;
    setCallFrameStack(frames);
    setCallFrame(frames.length ? frames[frames.length - 1] : null);
    callFrameSeqRef.current = Math.max(callFrameSeqRef.current, 0, ...frames.map((f) => f.id || 0));
    const stack = v.activeCallStack || [];
    activeCallStackRef.current = stack;
    setActiveCallStack(stack);
    const rec = v.recordedCalls || [];
    recordedCallsRef.current = rec;
    setRecordedCalls(rec);
    recordOrderRef.current = Math.max(0, ...rec.map((r) => r.order || 0));
    const loop = v.activeLoop ? { ...v.activeLoop, pulseActive: false } : null;
    activeLoopRef.current = loop;
    setActiveLoop(loop);
    if (loop) loopPulseCounterRef.current = Math.max(loopPulseCounterRef.current, loop.pulseKey || 0);
    const cond = v.activeCondition || null;
    activeConditionRef.current = cond;
    setActiveCondition(cond);
  }
  const persistRefreshState = useCallback((entryIndex, snapshot) => {
    liveEntryIndexRef.current = entryIndex;
    try {
      sessionStorage.setItem(REFRESH_STATE_KEY, JSON.stringify({
        code,
        executionLog: executionLogRef.current,
        entryIndex,
        snapshot,
        view: captureLiveView(),
        paused: !!isPausedRef.current,
        savedAt: Date.now(),
      }));
    } catch { /* sessionStorage unavailable/full — normal in-memory behavior continues */ }
  }, [code]);
  const clearRefreshState = useCallback(() => {
    try { sessionStorage.removeItem(REFRESH_STATE_KEY); } catch { /* ignore */ }
  }, []);
  // User edits invalidate the old animation checkpoint. The new source itself is still persisted
  // immediately, so a browser refresh never brings back an older/additional sample snippet.
  useEffect(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(REFRESH_STATE_KEY) || 'null');
      if (saved?.code !== code) {
        sessionStorage.setItem(REFRESH_STATE_KEY, JSON.stringify({
          code, executionLog: [], entryIndex: 0, snapshot: EMPTY_SNAP, savedAt: Date.now(),
        }));
      }
    } catch { /* ignore */ }
  }, [code]);
  const samplePendingRef = useRef(false); // sample snippet select hui hai — jo bhi agla execution_log aaye (async fetch ke baad), use poori animated "movie" ki tarah replay karo, snap mat karo

  const playTimer = useRef(null);
  const playGenRef = useRef(0); // StrictMode dev-mode guard: effect ek baar "phantom" mount+cleanup+mount hota hai —
  // isse phantom run ke andar spawn hue purane setTimeouts ko silently no-op bana dete hain (genRef mismatch pe skip)
  const playEntryRef = useRef(null); // niche wale mega-effect ke andar defined playEntry() ka latest reference —
  // taaki "Play" button, manual step ke baad resume karte waqt, use apne alag drain-loop se bhi call kar sake

  // ---- PAUSE ENGINE: har animation-timeout is registry se guzarta hai, taaki Pause button
  // screen ko EXACT usi instant pe freeze kar sake — chahe koi connector line beech mein khinch
  // rahi ho, box abhi fly kar raha ho, ya loop-pulse abhi track pe ghoom raha ho. Poore ek
  // "line poori hone tak ruko" jaisa soft-pause nahi — yeh turant, mid-animation bhi rok deta hai. ----
  const pausableTimersRef = useRef(new Map()); // id -> { fire, delay, startedAt, timerId }
  const pausableIdRef = useRef(0);
  function pausableSetTimeout(fn, delay) {
    delay = scaleMs(delay); // global speed slider yahin se saari auto-play delays scale karta hai
    const id = ++pausableIdRef.current;
    const timerId = window.setTimeout(() => { pausableTimersRef.current.delete(id); fn(); }, delay);
    pausableTimersRef.current.set(id, { fire: fn, delay, startedAt: performance.now(), timerId });
    return id;
  }
  // Manual step animations need their own generation guard. Without it, a delayed callback
  // from the previous Step Back/Forward can fire after a newer step has started and overwrite
  // the cursor/state — exactly the "gets stuck one step above the beginning" failure mode.
  const stTimeout = useCallback((fn, delay) => {
    const gen = manualStepGenRef.current;
    return window.setTimeout(() => {
      if (manualStepGenRef.current === gen) fn();
    }, scaleMs(delay));
  }, [scaleMs]);
  function pausableClearTimeout(id) {
    const entry = pausableTimersRef.current.get(id);
    if (entry && entry.timerId != null) window.clearTimeout(entry.timerId);
    pausableTimersRef.current.delete(id);
  }
  function clearAllPausableTimers() {
    pausableTimersRef.current.forEach((entry) => { if (entry.timerId != null) window.clearTimeout(entry.timerId); });
    pausableTimersRef.current.clear();
  }
  // Pause: har pending timer ki BAAKI (remaining) delay yaad rakh ke uska real setTimeout cancel
  // kar do — koi fn() abhi fire nahi hoga jab tak resume na ho.
  function pauseAllPausableTimers() {
    pausableTimersRef.current.forEach((entry) => {
      if (entry.timerId != null) {
        window.clearTimeout(entry.timerId);
        entry.remaining = Math.max(0, entry.delay - (performance.now() - entry.startedAt));
        entry.timerId = null;
      }
    });
  }
  // Resume: har paused timer ko usi BAAKI delay ke saath dobara schedule karo — ekdum wahin se
  // jahan chhoda tha continue hota hai, shuru se nahi.
  function resumeAllPausableTimers() {
    pausableTimersRef.current.forEach((entry, id) => {
      if (entry.timerId == null) {
        entry.startedAt = performance.now();
        const remaining = entry.remaining ?? entry.delay;
        entry.timerId = window.setTimeout(() => { pausableTimersRef.current.delete(id); entry.fire(); }, remaining);
      }
    });
  }
  // pause ke exact instant se resume tak kitna waqt beeta — connector-draw ke rAF-tick engine
  // (jo performance.now() se elapsed nikalta hai, koi setTimeout nahi use karta) ko is gap ke
  // hisaab se apne startTime shift karne padte hain, warna resume hote hi woh "jump-forward" kar
  // jaata (jaise pause ka waqt bhi animation mein count ho gaya ho).
  const pauseStartedAtRef = useRef(null);

  // ---- live-typing animation queue (jaldi-jaldi 3-4 variables likhne par overlap/glitch fix) ----
  // Pehle: har naye "append-only" effect-run ka apna ALAG step/idx closure hota tha, aur playTimer
  // sirf LATEST closure ka timer track karta tha — purani closure ke andar ke internal setTimeouts
  // (SPAWN_MS jaisi lambi delays) untracked reh jaate the aur baad mein fire ho ke naye variable
  // ki state ko beech mein hi overwrite kar dete the (isliye "hadbadi"/glitch box settle hone ke baad).
  // Ab saari naye entries isi ek shared queue mein push hoti hain, aur SIRF EK drain loop (jo
  // effect re-runs ke paar bhi zinda rehta hai) unhe ek-ek karke, poori holdMs khatam hone ke
  // baad hi, uthata hai — isliye do animations kabhi ek saath active nahi hoti.
  const animQueueRef = useRef([]);       // pending execution_log entries jo abhi tak animate nahi hue
  const animRunningRef = useRef(false);  // ek waqt mein sirf EK drain loop chale
  const queuedLenRef = useRef(0);        // ab tak validLog ke kitne entries queue mein daale ja chuke hain (StrictMode double-invoke se duplicate-push rokne ke liye)
  // Live typing: loop header events are held here until the editor actually exits
  // that loop's indentation scope. This is deliberately separate from loopPreview:
  // READY can appear while typing, but LAP/pulse must wait for dedent.
  const deferredLoopLinesRef = useRef(new Set());
  const releasedLoopLinesRef = useRef(new Set());

  const lineRefs = useRef({});
  const anchorRefs = useRef({});
  const boxRefs = useRef({});
  const coreRef = useRef(null);
  // custom caret ke liye — native caret ki thickness/letter-gap control nahi hoti CSS se,
  // isliye apna khud ka caret element draw karke uski position code-text ke actual DOM
  // se calculate karte hain (monospace font hai isliye char-width fixed hai)
  const codeTextRefs = useRef({});
  const caretElRef = useRef(null);
  // editor keydown handling (Tab/Shift+Tab/Enter/Backspace indentation) — textarea ko
  // directly access karne ke liye ref, aur programmatic edits ke baad selection ko
  // restore karne ke liye pending range (controlled <textarea> hai, isliye DOM selection
  // sirf agla render commit hone ke baad hi set ho sakti hai)
  const editorTextareaRef = useRef(null);
  const pendingSelectionRef = useRef(null);
  const codeScrollRef = useRef(null);
  const codeLinesRef = useRef(null);  // highlighted lines ka wrapper — textarea ke scroll offset ke hisaab se shift hota hai
  // EDITOR SCROLL MODEL (single scroller): sirf <textarea> asli scroller hai (user isi ko scroll karta hai, isi ke
  // scrollbars dikhte hain). Highlighted lines ka wrapper (.ov-code-lines) khud scroll nahi karta — uska
  // left/top textarea ke scrollLeft/scrollTop ka negative rakha jaata hai. (transform nahi, position:relative
  // offsets — kyunki transform ek stacking context bana deta jisse hazard icons textarea ke NEECHE chale jaate.)
  const syncCodeLinesToTextarea = useCallback(() => {
    const ta = editorTextareaRef.current, ln = codeLinesRef.current;
    if (!ta || !ln) return;
    ln.style.left = `${-ta.scrollLeft}px`;
    ln.style.top = `${-ta.scrollTop}px`;
  }, []);
  const codePaneRef = useRef(null);   // editor panel wrapper — native (non-passive) wheel listener isi pe lagta hai
  const vizPaneRef = useRef(null);    // animation/viz panel wrapper — isi tarah native wheel listener isi pe
  // Grid + circular shadow (vignette) ko clip ki height se free rakhne ke liye: clip ke upar jo bhi
  // in-flow cheez baithti hai (CALL STACK panel) uski height yahan measure hoti hai, taaki background
  // layer hamesha breadcrumb ke neeche se poore pane tak ek constant box rahe.
  const [vizBgOffset, setVizBgOffset] = useState(0);
  const charWidthRef = useRef(0);
  const spawnCellRef = useRef(null); // naya variable jab tak CENTER mein hai, connector isi tak jaata hai (fly hone se pehle)
  const terminalMarkerRef = useRef(null); // terminal ke andar "current line" position — print connector isi tak jaata hai
  // Terminal auto-scroll ab ek TOGGLE hai (header ka "AUTO" button). Default OFF: naya output aane par
  // scroll position nahi chhedte, taaki user purana output padhte hue naya output compare kar sake.
  // OFF hone par jab bhi body bottom pe nahi hoti, neeche ek "LATEST" banner dikhta hai jisme last
  // output line hoti hai (naya output unseen ho toh "N NEW" badge + glow). Banner click -> bottom pe
  // smooth scroll. Galti se upar scroll ho jaaye tab bhi wahi banner seedha neeche le jaata hai.
  const terminalBodyRef = useRef(null);
  const terminalSeenRef = useRef(0);              // bottom pe rehte hue user ne kitni lines dekh li
  const [terminalAutoScroll, setTerminalAutoScroll] = useState(false);
  const [terminalLatestVisible, setTerminalLatestVisible] = useState(true);
  const [terminalUnseen, setTerminalUnseen] = useState(0);
  // Print connector ka target ab sirf "cursor marker" nahi — output line kahan hai uske hisaab se decide hota hai:
  //   * line terminal ke visible area mein  -> seedha wahi line (marker)
  //   * line neeche scroll ke bahar        -> neeche wala LATEST banner (jab tak woh banner hai)
  //   * line upar scroll ke bahar (purana) -> terminal ke upar ek temporary "peek" banner (us line ka
  //                                            text dikhata hai), connector usi ko point karta hai
  const terminalLatestRef = useRef(null);   // neeche wale LATEST banner ka DOM node
  const terminalPeekRef = useRef(null);     // upar wale peek banner ka DOM node
  const terminalPeekReqRef = useRef(null);  // { row, timer } — abhi kaunsi purani line ka peek chal raha
  const [terminalPeek, setTerminalPeek] = useState(null); // { row, text }
  const clearTerminalPeek = () => {
    const cur = terminalPeekReqRef.current;
    if (cur?.timer) clearTimeout(cur.timer);
    terminalPeekReqRef.current = null;
    setTerminalPeek(null);
  };
  const requestTerminalPeek = (rowIdx) => {
    const cur = terminalPeekReqRef.current;
    if (cur && cur.row === rowIdx) return; // pehle se dikh raha
    if (cur?.timer) clearTimeout(cur.timer);
    const text = consoleLinesRef.current[rowIdx];
    // connector (draw+fade) ke khatam hone ke thodi der baad peek khud hat jaata hai
    const timer = setTimeout(() => { terminalPeekReqRef.current = null; setTerminalPeek(null); }, scaleMs(DRAW_MS + FADE_MS) + 1400);
    terminalPeekReqRef.current = { row: rowIdx, timer };
    setTerminalPeek({ row: rowIdx, text: text == null ? '' : String(text) });
  };
  // NOTE: upar wala "peek" branch abhi dormant hai (saare flows newest line ke liye hain) — selective-line /
  // previous-output visualization aane par chalega. Details: PEEK_BANNER_NOTE.md
  // rowIdx wali output line ke liye connector ka DOM target chunta hai (upar wale comment ke hisaab se).
  // null return karna = "abhi target ready nahi", caller (drawPrintConnectorWhenReady) retry karta hai.
  const resolveTerminalPrintTarget = (rowIdx) => {
    const marker = terminalMarkerRef.current;
    const body = terminalBodyRef.current;
    if (!marker || !body) return null;                 // terminal abhi mount nahi hua — caller retry karega
    const rows = body.querySelectorAll('.ov-terminal-row');
    const row = rows[rowIdx];
    if (!row) return null;                             // is print ki row abhi commit nahi hui — marker pe fallback KABHI nahi (random jagah jaata tha)
    const b = body.getBoundingClientRect();
    const r = row.getBoundingClientRect();
    const isLast = rowIdx === rows.length - 1;
    if (r.top < b.top - 1 || r.bottom > b.bottom + 1) {
      // Row scroll-area ke bahar (auto-scroll OFF). Sirf us print ki APNI line ka banner chalega:
      //  * newest line + neeche  -> LATEST banner (uska text isi line ka hai)
      //  * baaki sab (upar/neeche purani line) -> peek banner jo exactly isi row ka text dikhata hai
      if (isLast && r.top >= b.top - 1) return terminalLatestRef.current; // null => banner mount hone tak retry
      requestTerminalPeek(rowIdx);
      return terminalPeekRef.current;                  // null => peek mount hone tak retry
    }
    if (isLast) {
      const m = marker.getBoundingClientRect();
      if (m.top >= b.top && m.bottom <= b.bottom + 1) return marker; // latest line, visible
    }
    return row;
  };
  const scrollTerminalToRow = (rowIdx) => {
    const el = terminalBodyRef.current;
    const row = el?.querySelectorAll('.ov-terminal-row')[rowIdx];
    if (!el || !row) return;
    el.scrollTo({ top: Math.max(0, row.offsetTop - 12), behavior: 'smooth' });
  };
  const syncTerminalScroll = () => {
    const el = terminalBodyRef.current;
    if (!el) return;
    const len = consoleLines.length;
    // "Latest visible" = last output line poori tarah body ke visible area ke andar hai. Pehle yahan
    // scrollHeight-based "bottom ke paas hai?" check tha — lekin body ke bottom padding + cursor ki
    // extra row ki wajah se, last line poori dikh rahi hote hue bhi banner aa jaata tha. Ab sirf tab
    // aata hai jab last line ko dekhne ke liye sach mein scroll karna padega.
    let latestVisible = true;
    const rows = el.querySelectorAll('.ov-terminal-row');
    const lastRow = rows[rows.length - 1];
    if (lastRow) {
      latestVisible = lastRow.getBoundingClientRect().bottom <= el.getBoundingClientRect().bottom + 1;
    }
    if (latestVisible || terminalSeenRef.current > len) terminalSeenRef.current = len; // reset/clear pe bhi sahi
    const peekReq = terminalPeekReqRef.current;
    if (peekReq) {
      const pr = rows[peekReq.row];
      if (!pr || pr.getBoundingClientRect().top >= el.getBoundingClientRect().top - 1) clearTerminalPeek();
    }
    setTerminalLatestVisible(latestVisible);
    setTerminalUnseen(latestVisible ? 0 : Math.max(0, len - terminalSeenRef.current));
  };
  const scrollTerminalToLatest = (smooth = true) => {
    const el = terminalBodyRef.current;
    if (!el) return;
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' });
  };
  // naya output: AUTO on ho toh neeche snap, warna sirf banner/unseen count sync
  useLayoutEffect(() => {
    const el = terminalBodyRef.current;
    if (!el) return;
    if (terminalAutoScroll) el.scrollTop = el.scrollHeight;
    syncTerminalScroll();
  }, [consoleLines, terminalAutoScroll]);
  // terminal (re)open pe latest dikhao
  useLayoutEffect(() => {
    const el = terminalBodyRef.current;
    if (!el) return;
    el.scrollTop = el.scrollHeight;
    clearTerminalPeek();
    syncTerminalScroll();
  }, [terminalVisible]);
  // resize drag pe scroll nahi chhedte, bas banner sync
  useLayoutEffect(() => { syncTerminalScroll(); }, [terminalHeight]);
  const diamondRef = useRef(null); // if/elif diamond (ya else ka fallback tag, mutually exclusive) — condition connector isi tak jaata hai
  const loopNodeRef = useRef(null); // for/while loop-node — loop header connector isi tak jaata hai

  const svgFixedRef = useRef(null);
  const declareAnims = useRef(new Map());
  // Function-call connectors have an independent lifecycle from declare/operation connectors.
  const callAnims = useRef(new Map());
  // Print connectors have their own animation lane. They target the terminal cursor,
  // whose DOM position can change when stdout rows are committed/scrolled. Keeping
  // print paths out of the declare/operation ticker prevents a later layout change
  // from rewriting an already-started print path mid-flight.
  const printAnims = useRef(new Map());
  const printBoxSeqRef = useRef(0); // har print ke "Printing..." box ka unique id (purane callback se naya box na hate)
  const pendingPrintConnectorRef = useRef(null);
  const printConnectorVersionRef = useRef(0);

  // isPaused badalte hi: (1) saare pending animation-timeouts freeze/resume karo, (2) rAF-driven
  // connector-draw (declare/print) ke elapsed-time reference ko pause-duration jitna shift karo
  // taaki resume pe woh "jump-forward" na kare, (3) loop-pulse dot ke native SVG SMIL
  // (animateMotion) ko bhi pauseAnimations()/unpauseAnimations() se rok/chala do.
  useEffect(() => {
    const svgs = document.querySelectorAll('.ov-loop-track-svg');
    if (isPaused) {
      pauseStartedAtRef.current = performance.now();
      pauseAllPausableTimers();
      svgs.forEach((svg) => { try { svg.pauseAnimations?.(); } catch (_) { /* no-op */ } });
    } else {
      const pausedFor = pauseStartedAtRef.current != null ? performance.now() - pauseStartedAtRef.current : 0;
      pauseStartedAtRef.current = null;
      declareAnims.current.forEach((a) => { a.startTime += pausedFor; });
      callAnims.current.forEach((a) => { a.startTime += pausedFor; });
      printAnims.current.forEach((a) => { a.startTime += pausedFor; });
      resumeAllPausableTimers();
      svgs.forEach((svg) => { try { svg.unpauseAnimations?.(); } catch (_) { /* no-op */ } });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isPaused]);

  // Each conditional/loop connector request gets a generation number. If a newer
  // request for the same connector type starts, any older rAF retry chain becomes
  // stale and is not allowed to spawn a second connector later.
  const connectorRequestGenRef = useRef({});
  // Ephemeral condition/loop connectors are queued until React has committed the
  // state change that mounts their target. This avoids reading a previous render's
  // DOM ref without adding an arbitrary extra animation frame.
  const pendingEphemeralConnectorRef = useRef(null);
  const ephemeralConnectorVersionRef = useRef(0);
  // One completed execution-log print event must create one forward connector only.
  // This guards the print path against repeated effect observations of the same event.
  const drawnPrintEventKeysRef = useRef(new Set());

  // Same guard, for function-call transitions: one call_event='call'/'call+return' entry
  // must create one caller->definition connector only. Now that live-typing queues these
  // entries the same way it queues declare/print/loop, the same "repeated effect
  // observation" risk applies to them too — this stops a second spawn for an entry
  // already drawn, even if it gets re-derived into the queue by a later effect run.
  const drawnCallEventKeysRef = useRef(new Set());

  // Every editor edit creates a new code revision. Print connector requests are tied to the
  // revision that created them, so an execution-log response from the PREVIOUS code can never
  // resurrect a connector on a later keystroke. This is deliberately updated during render:
  // effect ordering cannot create a window in which an old request is still considered current.
  const codeRevisionRef = useRef(0);
  // PASTE: paste/drop se aaya code poora hota hai — user ko cursor dedent karke 'scope band' karne ki zaroorat nahi.
  // true hone par loopBodyReady() scope-closed requirement skip karta hai (jab tak user dobara type na kare).
  const pasteReleaseRef = useRef(false);
  // DEBUG TRACE: every print connector request gets a monotonically increasing token.
  // This is intentionally kept in the file so the browser console can prove which exact
  // request created a connector and whether it was stale when it reached spawn time.
  const printDebugSeqRef = useRef(0);
  const lastCodeRevisionValueRef = useRef(code);
  if (lastCodeRevisionValueRef.current !== code) {
    lastCodeRevisionValueRef.current = code;
    codeRevisionRef.current += 1;
    // A code edit is a hard boundary for print-connector playback. Do NOT let anything
    // belonging to the previous source survive into the next render, even for one frame.
    pendingPrintConnectorRef.current = null;
    printConnectorVersionRef.current += 1;
    connectorRequestGenRef.current.print = (connectorRequestGenRef.current.print || 0) + 1;
    drawnPrintEventKeysRef.current.clear();
    drawnCallEventKeysRef.current.clear();
    console.debug('[PRINT-CONNECTOR] CODE_REVISION', { revision: codeRevisionRef.current, code: code.slice(0, 120) });
  }
  const codeRevision = codeRevisionRef.current;

  // IMPORTANT: a code edit invalidates PENDING/future print work, but must NOT clear a
  // connector that is ALREADY in flight. Clearing visible print paths here made the
  // connector itself flicker/disappear on every keystroke in `print(...)`. The stale
  // request is already blocked by the revision/version guards above; let an in-flight
  // connector finish its own DRAW_MS + FADE_MS animation naturally.

  const lines = code.split('\n');
  // drain-loop ka `playEntry` closure kabhi-kabhi us render se ZYADA der zinda rehta hai jisne use
  // banaya tha (naye entries baad ki renders se isi queue mein push hote hain) — agar woh seedha
  // closed-over `lines` padhega toh use SIRF utni hi lines dikhengi jitni loop shuru hone ke waqt
  // thi (isi wajah se "d=23" jaisi baad mein typed line ka lines[1] undefined aata tha aur uski
  // animation silently skip ho jaati thi). Isliye playEntry hamesha `linesRef.current` se padhega.
  const linesRef = useRef(lines);
  linesRef.current = lines;

  // Static function-name -> definition-line map. This is deliberately derived from the
  // SOURCE, not from the currently visible editor viewport, so a function-call connector
  // can keep targeting the real definition even when that line is scrolled off-screen.
  const functionDefinitionLines = useMemo(() => {
    const map = {};
    lines.forEach((raw, idx) => {
      const parsed = parseLine(raw);
      if (parsed.type === 'funcdef' && parsed.name) map[parsed.name] = idx + 1;
    });
    return map;
  }, [lines]);
  const functionDefinitionLinesRef = useRef(functionDefinitionLines);
  functionDefinitionLinesRef.current = functionDefinitionLines;

  // Source-level call sites. A backend `call` event marks the first executed line INSIDE
  // the callee, so the execution log is not guaranteed to contain the actual `foo()` line
  // immediately before that event (and during live typing it may not contain it at all).
  // Keep the source call sites available as a deterministic fallback for the connector origin.
  const functionCallSites = useMemo(() => {
    const map = {};
    lines.forEach((raw, idx) => {
      const trimmed = raw.trim();
      if (!trimmed || /^def\s+/.test(trimmed) || /^(if|elif|for|while)\b/.test(trimmed) || /^print\s*\(/.test(trimmed)) return;
      const re = /\b([A-Za-z_]\w*)\s*\(/g;
      let m;
      while ((m = re.exec(trimmed))) {
        const name = m[1];
        if (!map[name]) map[name] = [];
        map[name].push(idx + 1);
      }
    });
    return map;
  }, [lines]);
  const functionCallSitesRef = useRef(functionCallSites);
  functionCallSitesRef.current = functionCallSites;

  // SCOPE MAP — sirf loop (for/while) aur condition (if/elif/else) headers hi scope banate hain
  // (abhi functions nahi hain is language mein). Python-style indentation se compute karte hain:
  // har line ke liye uske enclosing scopes ka stack (outermost pehle, innermost last). Ek
  // if/elif/else chain teeno alag scope ids maante hain (har header apna scope), taaki chaho toh
  // "elif" branch ki speed "if" se alag bhi set kar sako.
  const scopeInfo = useMemo(() => {
    const scopeOfLine = {};   // lineNumber -> [scopeId, ...] innermost last
    const scopeMeta = {};     // scopeId -> { line, kind: 'loop'|'condition', label }
    const scopeOrder = [];    // list of scopeIds in source order, for UI listing
    const stack = [];         // { indent, id }
    lines.forEach((raw, idx) => {
      const lineNo = idx + 1;
      const trimmed = raw.trim();
      if (trimmed === '') { scopeOfLine[lineNo] = stack.map((s) => s.id); return; }
      const indent = raw.length - raw.trimStart().length;
      while (stack.length && indent <= stack[stack.length - 1].indent) stack.pop();
      scopeOfLine[lineNo] = stack.map((s) => s.id);
      const isLoopHeader = /^(for|while)\b.*:$/.test(trimmed);
      const isCondHeader = /^(if|elif)\b.*:$/.test(trimmed) || trimmed === 'else:' || /^(match|case)\s+.+:$/.test(trimmed);
      if (isLoopHeader || isCondHeader) {
        const id = `L${lineNo}`;
        scopeMeta[id] = {
          line: lineNo,
          kind: isLoopHeader ? 'loop' : 'condition',
          label: trimmed.replace(/:$/, ''),
        };
        scopeOrder.push(id);
        stack.push({ indent, id });
      }
    });
    return { scopeOfLine, scopeMeta, scopeOrder };
  }, [lines]);
  const scopeInfoRef = useRef(scopeInfo);
  useEffect(() => { scopeInfoRef.current = scopeInfo; }, [scopeInfo]);
  const perLineHazards = useMemo(() => lintAllLines(lines, executionLog), [code, executionLog]); // eslint-disable-line react-hooks/exhaustive-deps
  // ek line crash ho jaaye toh bhi baaki successfully-executed lines animate hote rehne chahiye —
  // sirf error waali entry ko hi filter out karo, poore executionLog ko blank mat maano
  // Har execution-log entry ko uski INVOCATION id (`__inv`) milti hai: N-th function call = N, top-level = 0.
  // Isse same function ke alag-alag calls (analyze(4), analyze(2), analyze(0)) alag identity rakhte hain —
  // dedupe/queue signature ab function-name pe nahi, invocation pe unique hota hai. Entries same objects
  // hi rehte hain (sirf `__inv` stamp hota hai), isliye executionLog.indexOf(entry) jaise identity checks safe hain.
  const validLog = useMemo(() => {
    // Reorder PEHLE (error entries ke saath), filter BAAD mein: backend call-site entry pe bhi error laga deta hai
    // (unwind), aur use filter kar dene se x ka WAITING -> FAILED box kabhi banta hi nahi. Sirf failed call-assign
    // entry bachti hai; baaki error entries pehle jaise filter hoti hain.
    const base = reorderCallAssignments(executionLog, linesRef.current)
      .filter((e) => !e.error || (e.__callAssign && e.__callFailed));
    applyScopeAliases(base, linesRef.current); // local-vs-global same naam => alag box (sirf takraav hone par)
    let seq = 0;
    const invStack = [];
    base.forEach((e) => {
      if (e.call_event === 'call' || e.call_event === 'call+return') { seq += 1; invStack.push(seq); }
      e.__inv = invStack.length ? invStack[invStack.length - 1] : 0;
      if (e.call_event === 'return' || e.call_event === 'call+return') invStack.pop();
    });
    stampLocalDrops(base, linesRef.current); // function return pe uske locals ke var-row hatane ki list (`__dropLocals`)
    return base;
  }, [executionLog]);
  const allSteps = useMemo(() => {
    if (!validLog.length) return [];
    return buildAllSteps(validLog, lines);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [validLog, code]);

  const refreshBoundaryForStep = useCallback((stepIndex) => {
    const st = allSteps[stepIndex];
    if (!st) return { entryIndex: 0, snapshot: EMPTY_SNAP };
    const entryIndex = st.entryIndex;
    const first = allSteps.findIndex((x) => x.entryIndex === entryIndex);
    return {
      entryIndex,
      snapshot: first > 0 ? allSteps[first - 1].after : EMPTY_SNAP,
    };
  }, [allSteps]);

  /* ---------- custom caret: thickness aur letter-gap dono precisely control karne ke liye ---------- */
  useEffect(() => {
    // ek chhota hidden probe span se monospace char-width ek baar measure kar lo
    const probe = document.createElement('span');
    probe.style.position = 'fixed';
    probe.style.visibility = 'hidden';
    probe.style.whiteSpace = 'pre';
    probe.style.fontFamily = "'SFMono-Regular','Consolas','Liberation Mono',Menlo,monospace";
    probe.style.fontSize = '13px';
    probe.textContent = 'M'.repeat(20);
    document.body.appendChild(probe);
    charWidthRef.current = probe.getBoundingClientRect().width / 20;
    document.body.removeChild(probe);
  }, []);

  const updateCaretPosition = useCallback(() => {
    const textEl = codeTextRefs.current[cursorLine];
    const caretEl = caretElRef.current;
    const scrollEl = codeScrollRef.current;
    if (!textEl || !caretEl || !scrollEl || !charWidthRef.current) return;
    const textRect = textEl.getBoundingClientRect();
    const scrollRect = scrollEl.getBoundingClientRect();
    const left = textRect.left - scrollRect.left + scrollEl.scrollLeft
      + cursorCol * charWidthRef.current + CARET_LETTER_GAP;
    // caret ki height ab line-height ke pure box (24.7px) jitni lambi nahi — font-size ke
    // hisaab se ek normal-dikhne wali height leke line ke beech mein vertically center hoti hai
    const caretHeight = CARET_HEIGHT;
    const top = textRect.top - scrollRect.top + scrollEl.scrollTop + (textRect.height - caretHeight) / 2;
    caretEl.style.transform = `translate(${left}px, ${top}px)`;
    caretEl.style.height = `${caretHeight}px`;
  }, [cursorLine, cursorCol, code]);

  useLayoutEffect(() => { syncCodeLinesToTextarea(); }, [code, syncCodeLinesToTextarea]);
  useEffect(() => { updateCaretPosition(); }, [updateCaretPosition]);

  // VS Code jaisa "reveal caret": caret (line, col) jahan bhi ho, textarea ka scroll usse wahan le aata hai
  // jahan woh dikhe. Native typing/arrow-keys/click ke liye browser yeh khud karta hai, lekin
  // ta.setSelectionRange() (Enter/Tab/Backspace ke custom handlers) browser ko reveal NAHI karwata —
  // isliye lambi line likh ke Enter dabane par caret margin pe chala jaata tha par view wahin (right mein) atka rehta tha.
  // Caret start ke paas ho toh scrollLeft 0 tak wapas aata hai, taaki line numbers / margin bhi dikhein.
  const revealCaretInTextarea = useCallback((line, col) => {
    const ta = editorTextareaRef.current;
    const cw = charWidthRef.current;
    if (!ta || !cw) return;
    const cs = window.getComputedStyle(ta);
    const padL = parseFloat(cs.paddingLeft) || 0;
    const padT = parseFloat(cs.paddingTop) || 0;
    const lh = parseFloat(cs.lineHeight) || 24.7;
    const caretX = padL + col * cw;           // textarea content coordinates
    const caretTop = padT + (line - 1) * lh;
    const viewW = ta.clientWidth, viewH = ta.clientHeight;
    let sl = ta.scrollLeft, st = ta.scrollTop;
    const leftMargin = padL + 24, rightMargin = 32;
    if (caretX - leftMargin < sl) sl = Math.max(0, caretX - leftMargin);
    else if (caretX + rightMargin > sl + viewW) sl = caretX + rightMargin - viewW;
    if (caretTop - lh < st) st = Math.max(0, caretTop - lh);
    else if (caretTop + lh * 2 > st + viewH) st = caretTop + lh * 2 - viewH;
    if (sl !== ta.scrollLeft) ta.scrollLeft = sl;
    if (st !== ta.scrollTop) ta.scrollTop = st;
    syncCodeLinesToTextarea();
  }, [syncCodeLinesToTextarea]);

  // Tab / Shift+Tab / Enter / Backspace programmatic edits (setCode) ke baad, controlled
  // <textarea> ka DOM selection reset ho jaata hai jab tak hum use khud restore na karein.
  // pendingSelectionRef mein target range store hoti hai, aur yeh effect `code` commit
  // hone ke turant baad (paint se pehle) usse apply karta hai — taaki caret sahi jagah dikhe.
  useLayoutEffect(() => {
    const pending = pendingSelectionRef.current;
    if (!pending || !editorTextareaRef.current) return;
    pendingSelectionRef.current = null;
    const ta = editorTextareaRef.current;
    ta.setSelectionRange(pending.start, pending.end);
    const before = pending.value.slice(0, pending.start);
    const beforeLines = before.split('\n');
    setCursorLine(beforeLines.length);
    setCursorCol(beforeLines[beforeLines.length - 1].length);
    revealCaretInTextarea(beforeLines.length, beforeLines[beforeLines.length - 1].length);
  }, [code]);

  // Editor indentation logic (Python-style). Native <textarea> Tab/Enter/Backspace behavior
  // yahan tak koi custom handling nahi thi — Tab focus se bahar chala jaata tha, Enter
  // indentation carry nahi karta tha, aur Backspace sirf ek character hataata tha. Isse
  // function ke andar indent karne ke baad bahar dedent karke continue karna practically
  // tootaa hua tha. Yeh handler minimum targeted fix hai: existing onChange/onSelect
  // logic ko chhua nahi hai, sirf teen keys (Tab, Enter, Backspace) ke liye explicit
  // behavior add kiya hai.
  const INDENT_UNIT = '    '; // 4 spaces
  const handleEditorKeyDown = useCallback((e) => {
    const ta = e.target;
    const value = ta.value;
    const selStart = ta.selectionStart;
    const selEnd = ta.selectionEnd;

    const applyEdit = (newValue, newStart, newEnd) => {
      pasteReleaseRef.current = false; // Tab/Enter/Backspace = normal typing, paste-release khatam
      pendingSelectionRef.current = { start: newStart, end: newEnd, value: newValue };
      setCode(newValue);
    };

    if (e.key === 'Tab') {
      e.preventDefault();
      const startLineIdx = value.slice(0, selStart).split('\n').length - 1;
      const endLineIdx = value.slice(0, selEnd).split('\n').length - 1;

      if (!e.shiftKey && startLineIdx === endLineIdx && selStart === selEnd) {
        // simple case: cursor with no selection, single line — insert 4 spaces at cursor
        const newValue = value.slice(0, selStart) + INDENT_UNIT + value.slice(selEnd);
        const pos = selStart + INDENT_UNIT.length;
        applyEdit(newValue, pos, pos);
        return;
      }

      // block indent/dedent — selection spans one or more full lines
      const lines = value.split('\n');
      const lineStartOffsets = [];
      { let acc = 0; for (const l of lines) { lineStartOffsets.push(acc); acc += l.length + 1; } }

      let firstLine = startLineIdx;
      let lastLine = endLineIdx;
      // agar selection end exactly kisi line ke shuru mein hai (col 0) aur us line ko chhua
      // nahi gaya, toh use range se exclude karo (jaise normal editors karte hain)
      if (lastLine > firstLine && selEnd === lineStartOffsets[lastLine]) lastLine--;

      let delta = 0; // selection start offset adjustment
      let firstLineDelta = 0;
      const newLines = lines.map((line, idx) => {
        if (idx < firstLine || idx > lastLine) return line;
        if (e.shiftKey) {
          let removeCount = 0;
          while (removeCount < line.length && removeCount < INDENT_UNIT.length && line[removeCount] === ' ') removeCount++;
          if (removeCount === 0 && line[0] === '\t') removeCount = 1;
          if (idx === firstLine) firstLineDelta = -removeCount;
          delta -= removeCount;
          return line.slice(removeCount);
        } else {
          if (idx === firstLine) firstLineDelta = INDENT_UNIT.length;
          delta += INDENT_UNIT.length;
          return INDENT_UNIT + line;
        }
      });

      const newValue = newLines.join('\n');
      const newStart = Math.max(lineStartOffsets[firstLine], selStart + firstLineDelta);
      const newEnd = selEnd + delta;
      applyEdit(newValue, newStart, newEnd);
      return;
    }

    if (e.key === 'Enter') {
      e.preventDefault();
      const before = value.slice(0, selStart);
      const after = value.slice(selEnd);
      const currentLine = before.slice(before.lastIndexOf('\n') + 1);
      const indentMatch = currentLine.match(/^[ \t]*/);
      let indent = indentMatch ? indentMatch[0] : '';
      // ':' pe khatam hone wali line (if/for/while/def/elif/else) ke baad ek extra level
      if (/:\s*$/.test(currentLine.trimEnd())) indent += INDENT_UNIT;
      const insertion = '\n' + indent;
      const newValue = before + insertion + after;
      const pos = before.length + insertion.length;
      applyEdit(newValue, pos, pos);
      return;
    }

    if (e.key === 'Backspace' && selStart === selEnd && selStart > 0) {
      const before = value.slice(0, selStart);
      const lineStart = before.lastIndexOf('\n') + 1;
      const beforeOnLine = before.slice(lineStart);
      const col = beforeOnLine.length;
      // sirf tab-dedent karo agar cursor se pehle poori line indentation (sirf spaces) hai
      if (col > 0 && /^ +$/.test(beforeOnLine)) {
        const removeCount = (col % INDENT_UNIT.length) || INDENT_UNIT.length;
        const newValue = value.slice(0, selStart - removeCount) + value.slice(selEnd);
        const pos = selStart - removeCount;
        e.preventDefault();
        applyEdit(newValue, pos, pos);
        return;
      }
      // warna default browser backspace behavior (single char delete) ko chalne do —
      // existing onChange handler already usse sambhal leta hai
    }
  }, []);

  useEffect(() => {
    // agar manual stepping ke beech hi code/executionLog badal jaye, purani cursor position ab invalid ho sakti hai —
    // safe reset kar do (shuru se step karo) taaki state corrupt na ho
    if (manualMode && !(editorClearPreserveRef.current && code.trim() === '')) {
      commitStepCursor(0);
      applyPending({}); setRevealedVars({}); setVarOrder([]); setConsoleLines([]); consoleLinesRef.current = [];
      setTempOrder([]); setTempValues({}); setActiveOp(null); activeConditionRef.current = null; setActiveCondition(null); markActiveLine(null); resetCallFrame();
      clearDeclareAnims(); clearPrintAnims(); setSpawningVar(null); knownVarsRef.current = new Set(); setActiveLoop(null); deferredLoopLinesRef.current.clear(); releasedLoopLinesRef.current.clear(); loopPulseCounterRef.current = 0;
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [allSteps]);

  /* ---------- backend ---------- */
  // Real-time Visualizer (Settings). ON (default) = code type karte hi visualization update hoti hai.
  // OFF = typing se visualization/backend call nahi badalti; sirf "Visualise" button (ya Sample click) se hoti hai.
  const [realTimeVisualize, setRealTimeVisualize] = useState(true);
  const realTimeRef = useRef(true); // effect ko toggle par dobara chalaye bina latest value padhne ke liye
  realTimeRef.current = realTimeVisualize;
  const lastVisualizedCodeRef = useRef(null); // jis code ka log abhi executionLog mein hai (OFF -> ON sync ke liye)
  const visualizeRequestRef = useRef(0);
  // opts (optional): { code } = is text ko visualize karo (state update ka wait nahi), { movie: true } = result ko
  // poori animated "movie" ki tarah replay karo (snap nahi). Return: true = naya log aa gaya, false = fail/stale.
  const handleVisualize = useCallback(async (opts) => {
    const targetCode = opts && typeof opts.code === 'string' ? opts.code : code;
    const requestId = ++visualizeRequestRef.current;
    if (abortRef.current) abortRef.current.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    try {
      const res = await fetch('http://127.0.0.1:8000/visualize', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        signal: controller.signal, body: JSON.stringify({ code: targetCode }),
      });
      const data = await res.json();
      // AbortController normally handles this, but a response can still win a race after the
      // abort signal. Only the newest request is allowed to update executionLog.
      if (requestId !== visualizeRequestRef.current) return false;
      if (opts && opts.movie) samplePendingRef.current = true;
      lastVisualizedCodeRef.current = targetCode;
      setExecutionLog(data.execution_log || []);
      return true;
    } catch (err) {
      if (err.name !== 'AbortError') console.error('Could not connect to backend:', err);
      return false;
    }
  }, [code]);

  // Editor edit hone par purane run ka call-stack/replay state invalid ho jaata hai — ek jagah, taaki typing (ON),
  // aur OFF -> ON sync dono same reset use karein.
  const invalidateStaleRun = () => {
    // Editor mein koi bhi edit = purane run ke call records/Call Stack ab valid nahi (real-time visualisation naye code se
    // dobara banti hai) — isliye Call Stack aur function window turant reset.
    recordedCallsRef.current = []; setRecordedCalls([]); recordOrderRef.current = 0;
    activeCallStackRef.current = []; setActiveCallStack([]); resetCallFrame();
    setSelectedRecordedIdx(null); setReplayNotice(null);
    if (replayActiveRef.current) {
      // editor badla: replay log ab purana hai — agla log poore program ka fresh movie ki tarah chalega
      replayActiveRef.current = false;
      replayNextLineRef.current = null;
      replayRequestRef.current += 1;
      samplePendingRef.current = true;
      setSelectedRecordedIdx(null);
      setReplayNotice(null);
    }
  };

  useEffect(() => {
    // Real-time OFF: typing se kuch nahi badalta (na visualization, na call-stack records, na backend call).
    // Khaali editor (user ne sab hata diya ya Reset) ko chhod ke — wahan clear hona hi chahiye.
    if (code.trim() !== '') editorClearPreserveRef.current = false;
    // Refresh ke baad restored code par kuch nahi chalna chahiye (na backend call, na stale-run reset) — jab tak user
    // Play / Visualise na dabaye ya code edit na kare. (StrictMode double-run se bachne ke liye ref ko code se compare karte hain.)
    if (skipVisualizeForCodeRef.current != null) {
      if (skipVisualizeForCodeRef.current === code) { lastVisualizedCodeRef.current = code; return; }
      skipVisualizeForCodeRef.current = null;
    }
    if (!realTimeRef.current && code.trim() !== '') return;
    // Editor Clear: animation panel (call stack / function window included) preserve rahe — sirf log khaali karo
    if (code.trim() === '' && editorClearPreserveRef.current) { lastVisualizedCodeRef.current = ''; setExecutionLog([]); return; }
    invalidateStaleRun();
    if (code.trim() === '') { lastVisualizedCodeRef.current = ''; setExecutionLog([]); return; }
    const t = setTimeout(() => { if (realTimeRef.current) handleVisualize(); }, code.length > 300 ? 260 : 150);
    return () => clearTimeout(t);
  }, [code, handleVisualize]);

  // Real-time OFF -> ON: agar editor visualization se aage nikal chuka hai toh abhi sync karo (jaise typing karti).
  const rtPrevRef = useRef(true);
  useEffect(() => {
    const was = rtPrevRef.current;
    rtPrevRef.current = realTimeVisualize;
    if (was || !realTimeVisualize) return;
    if (code.trim() === '' || code === lastVisualizedCodeRef.current) return;
    invalidateStaleRun();
    handleVisualize();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [realTimeVisualize]);

  /* ---------- persistent rAF loop: sirf declare/operation connectors ko tick karta hai ---------- */
  useEffect(() => {
    let raf;
    const loop = () => {
      raf = requestAnimationFrame(loop);
      if (isPausedRef.current) return; // freeze: in-flight connector lines ko tick mat karo, jahan hain wahin ruke rahein
      tickDeclareConnectors();
      tickFunctionCallConnectors();
      tickPrintConnectors();
    };
    loop();
    return () => cancelAnimationFrame(raf);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  /* ---------- declare/operation connector engine (eased draw + fade) ---------- */
  // Code-line anchors normally sit just after the rendered source text. For a very long
  // line that text can extend past the editor panel and physically into the viz panel.
  // Keep the connector INSIDE the editor by a small visual gap. This helper is used for
  // BOTH ends of a connector, so normal Play/Visualise and reverse Step Back use the
  // exact same boundary rule.
  const CONNECTOR_EDITOR_GAP = 32;
  function connectorPointOf(el, otherCenter) {
    const center = centerOf(el);
    if (!center) return null;
    if (el?.classList?.contains('ov-anchor-dot') && codePaneRef.current) {
      const paneRect = codePaneRef.current.getBoundingClientRect();
      const maxX = paneRect.right - CONNECTOR_EDITOR_GAP;
      if (center.x > maxX) {
        return { x: maxX, y: center.y };
      }
    }
    if (el?.classList?.contains('ov-terminal-latest')) {
      // Yeh banner poori width ka hai lekin sirf 30px height ka — generic edge-of-rectangle
      // formula (edgeOf) uski height se constrain hoke hamesha uske TOP-CENTER ke paas hi
      // land karti thi (halfH bahut chhota hai, isliye scale-factor x-direction mein bhi
      // sirf thoda sa hi hilne deta tha). Banner ka LEFT edge — jahan "↓" arrow hai — connector
      // ka fixed target hai, height ke beech mein.
      const r = el.getBoundingClientRect();
      return { x: r.left + 22, y: r.top + r.height / 2 };
    }
    if (el?.classList?.contains('ov-terminal-row')) {
      // Output row poori width ka block hai — generic edgeOf() uske TOP edge par, text se bahut door
      // (row ke beech/right ki taraf) land karta tha, isliye connector "alag direction" mein jaata dikhta tha.
      // Print ka asli target row ka PROMPT (\">\") hai — row ke left edge par, vertical centre mein.
      const r = el.getBoundingClientRect();
      return { x: r.left + 10, y: r.top + r.height / 2 };
    }
    if (el?.classList?.contains('ov-terminal-cursor')) {
      // AUTO-scroll off ho aur cursor marker body ke scroll se bahar ho, toh connector screen ke
      // kisi random hisse mein end hone ki jagah terminal body ke visible edge par rukta hai
      const bodyEl = el.closest('.ov-terminal-body');
      if (bodyEl) {
        const br = bodyEl.getBoundingClientRect();
        if (center.y > br.bottom - 6) return { x: center.x, y: br.bottom - 36 }; // LATEST strip (30px) ke just upar
        if (center.y < br.top + 6) return { x: center.x, y: br.top + 6 };
      }
    }
    return edgeOf(el, otherCenter) || center;
  }

  function connectorStartOf(fromEl, toCenter) {
    return connectorPointOf(fromEl, toCenter);
  }

  // frozenElapsed (ms, optional): refresh ke baad paused-state restore ke liye — connector us progress par ruka hua dikhta hai
  // (tick usi elapsed ko use karta hai) jab tak Play/Visualise/Reset/step se clearDeclareAnims() na ho. Hamesha declareAnims mein jaata hai.
  function spawnDrawConnector(fromEl, toEl, type = 'declare', frozenElapsed = null) {
    const svg = svgFixedRef.current;
    const fromCenter = centerOf(fromEl), toCenter = centerOf(toEl);
    if (!svg || !fromCenter || !toCenter) return;
    const start = connectorStartOf(fromEl, toCenter) || fromCenter;
    const end = connectorPointOf(toEl, fromCenter) || toCenter;
    // Call connectors have their own restrained route and never borrow the
    // declare/operation lane offsets; those offsets are what made call lines
    // jump into exaggerated arcs when other connectors were active.
    const animationMap = (type === 'call' || type === 'funcreturn') ? callAnims.current : declareAnims.current;
    const offset = (type === 'call' || type === 'funcreturn') ? 0 : laneOffset(animationMap.size);
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('class', 'ov-draw-path');
    path.style.stroke = CONNECTOR_COLORS[type] || CONNECTOR_COLORS.declare;
    if (type === 'call' || type === 'funcreturn') path.style.strokeWidth = '1.8';
    const connectorColor = CONNECTOR_COLORS[type] || CONNECTOR_COLORS.declare;
    path.style.filter = (type === 'call' || type === 'funcreturn')
      ? `drop-shadow(0 0 4px ${connectorColor}99)`
      : `drop-shadow(0 0 5px ${connectorColor}b3)`;
    path.setAttribute('d', drawRoutedConnector(start, end, fromEl, toEl, offset, type));
    // IMPORTANT: draw-state (dash + opacity 0) insert se PEHLE set karo — spawnPrintConnector jaisa hi.
    // Pehle path pehle svg mein append hota tha aur style tick() ke next frame mein lagta tha, isliye
    // browser ek frame ke liye POORA connector paint kar deta tha (call connector: hello() -> def ka
    // pehle ek full flash, phir gayab, phir dobara scratch se draw = "do baar aa raha hai" wala bug).
    // Yeh flash ~1 frame ka hota hai, isliye screen-recording (30fps) mein aksar miss ho jaata hai
    // lekin live browser mein dikhta hai.
    const length = path.getTotalLength();
    path.style.strokeDasharray = length;
    path.style.strokeDashoffset = length;
    path.style.opacity = 0;
    svg.appendChild(path);
    // fromEl/toEl ke live DOM refs bhi save karte hain (sirf ek-baar-ki start/end coordinates nahi) — viz
    // pane zoom/pan ke transform (scale) ke andar hai, agar user draw/fade ke DAURAAN hi zoom/pan kare toh
    // anchors ki on-screen position badal jaati hai. Refs save karne se tickDeclareConnectors() har frame
    // taaza position se path re-draw kar sakta hai, warna line purani (stale) jagah pe hi ruki reh jaati
    // hai jabki box naye zoom/pan ki wajah se kahin aur dikh raha hota hai — yahi "yaha-vaha bhaagna" bug tha.
    animationMap.set(Math.random().toString(36).slice(2), {
      pathEl: path, length, startTime: performance.now() - (frozenElapsed != null ? frozenElapsed : 0), fromEl, toEl, offset,
      // refresh ke baad restore hua connector: frozenElapsed pe ruka rehta hai (tick usi elapsed ko use karta hai)
      frozen: frozenElapsed != null, frozenElapsed: frozenElapsed != null ? frozenElapsed : 0,
      // Keep a logical target identity as well as the current DOM node. When a user pins
      // something, React intentionally replaces the live node with the persistent center
      // snapshot. The logical key lets the connector retarget to that new node instead of
      // following a detached DOM element and disappearing.
      fromKey: fromEl?.dataset?.connectorTarget || null,
      toKey: toEl?.dataset?.connectorTarget || null,
      connectorType: type,
      // speed slider (global ya scope) jo bhi is waqt effective hai, usi se yeh connector ka apna
      // draw/fade duration FIX ho jaata hai (spawn ke waqt) — taaki baaki DRAW_MS/FADE_MS-based
      // setTimeout chains ke EXACT sync mein rahe, beech mein speed badle bhi toh yeh connector jump nahi karega
      drawMs: scaleMs(DRAW_MS), fadeMs: scaleMs(FADE_MS),
    });
  }
  // Function-call connector: source is the actual CALLER line, destination is the
  // function's definition line. Both anchors live in the full code document, so the
  // destination remains valid even when the definition is outside the current viewport.
  function spawnFunctionCallConnector(fromEl, toEl) {
    spawnDrawConnector(fromEl, toEl, 'call');
  }

  function spawnFunctionReturnConnector(fromEl, toEl) {
    spawnDrawConnector(fromEl, toEl, 'funcreturn');
  }


  function spawnPrintConnector(fromEl, toEl, onDone = null) {
    console.debug('[PRINT-CONNECTOR] SPAWN', { revision: codeRevisionRef.current, pending: pendingPrintConnectorRef.current, stack: new Error().stack });
    const svg = svgFixedRef.current;
    const fromCenter = centerOf(fromEl), toCenter = centerOf(toEl);
    if (!svg || !fromCenter || !toCenter) { if (onDone) onDone(); return; }
    const start = connectorStartOf(fromEl, toCenter) || fromCenter;
    const end = connectorPointOf(toEl, fromCenter) || toCenter;
    // Print uses the exact same editor -> visualizer S-curve geometry as variable/declare
    // connectors. Only its animation registry is separate because the terminal target has
    // its own draw/fade lifecycle.
    const offset = laneOffset(declareAnims.current.size);
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'path');
    path.setAttribute('class', 'ov-draw-path');
    path.style.stroke = CONNECTOR_COLORS.print || CONNECTOR_COLORS.declare;
    path.style.filter = `drop-shadow(0 0 5px ${CONNECTOR_COLORS.print || CONNECTOR_COLORS.declare}b3)`;
    // Print now calls the SAME shared routing function declare/loop connectors use
    // (instead of a separate duplicated copy of the math) — this guarantees the
    // shape can never drift apart again, whatever the connector's length/angle.
    path.setAttribute('d', drawRoutedConnector(start, end, fromEl, toEl, offset, 'print'));
    // IMPORTANT: initialize the draw state BEFORE inserting the path into the live SVG.
    // Otherwise the browser can paint one frame with the complete path visible (CSS opacity=1)
    // before tickPrintConnectors() gets its first requestAnimationFrame — that one-frame full-line
    // flash is the print-execution flicker.
    const length = path.getTotalLength();
    path.style.strokeDasharray = length;
    path.style.strokeDashoffset = length;
    path.style.opacity = 0;
    svg.appendChild(path);
    printAnims.current.set(Math.random().toString(36).slice(2), {
      pathEl: path, length, startTime: performance.now(), offset,
      drawMs: scaleMs(DRAW_MS), fadeMs: scaleMs(FADE_MS), onDone,
    });
  }

  function tickPrintConnectors() {
    const now = performance.now();
    printAnims.current.forEach((a, id) => {
      // IMPORTANT: print path geometry is intentionally frozen at the post-commit
      // terminal-marker position. The cursor may move when another stdout row is
      // inserted or the terminal body scrolls; following that moving ref every frame
      // is what makes the visible line jump/snap during the draw.
      const elapsed = now - a.startTime;
      const drawMs = a.drawMs ?? DRAW_MS, fadeMs = a.fadeMs ?? FADE_MS;
      if (elapsed <= drawMs) {
        const t = elapsed / drawMs;
        const eased = 1 - Math.pow(1 - t, 3);
        a.pathEl.style.strokeDasharray = a.length;
        a.pathEl.style.strokeDashoffset = a.length * (1 - eased);
        a.pathEl.style.opacity = 1;
      } else if (elapsed <= drawMs + fadeMs) {
        const t = (elapsed - drawMs) / fadeMs;
        a.pathEl.style.strokeDashoffset = 0;
        a.pathEl.style.opacity = 1 - t;
      } else {
        a.pathEl.remove();
        printAnims.current.delete(id);
        // connector poora khatam hone ke BAAD hi "Printing..." box hatao (box connector ka source hai)
        if (a.onDone) a.onDone();
      }
    });
  }

  function clearPrintAnims() {
    const done = [];
    printAnims.current.forEach((a) => { a.pathEl.remove(); if (a.onDone) done.push(a.onDone); });
    printAnims.current.clear();
    done.forEach((fn) => fn());
  }

  // print ka destination (terminalMarkerRef) ek conditionally-mounted card ke andar hota hai (declare/operation
  // ke boxRefs ki tarah hamesha-DOM-mein-maujood nahi) — agar terminal ka mount/re-mount ek render-frame late ho
  // jaaye toh ek flat setTimeout us exact instant pe ref ko null paa sakta hai aur connector silently skip ho
  // jaata hai. Yeh helper tab tak har frame retry karta hai jab tak dono refs mil na jayein.
  // triesLeft default pehle 20 tha (~333ms budget @60fps) — diamond/loop-node ke case mein
  // (CSS transition + content-dependent width + nested absolute positioning) settle hone mein
  // kabhi-kabhi isse zyada time lag jaata tha. Us case mein 20 tries khatam ho jaate the JABKI
  // rect abhi bhi unstable hota tha, aur neeche wala "forced fallback" branch usi unstable rect
  // se turant spawn kar deta tha — matlab agle hi tick() frame mein phir woh wahi purana
  // single-frame "snap" glitch reproduce ho jaata tha, bas thoda der se. Budget ko 60 tries
  // (~1s @60fps) tak badha diya taaki settle hone ka realistic time mil sake — terminal jaisे
  // static targets par ispe koi asar nahi (woh 2 frames mein hi stable ho ke turant spawn kar
  // dete hain, upar wali if(stable) branch se hi return ho jaata hai), sirf genuinely-slow-
  // settling nodes ko zyada patience milta hai.
  function drawConnectorWhenReady(getFromEl, getToEl, type, triesLeft = 60, prevRect = null, requestGen = null) {
    // A previous request can still be alive inside requestAnimationFrame retries
    // when the next loop/condition iteration starts. Give each top-level request
    // a generation and silently cancel stale retry chains before they can spawn a
    // second connector.
    if (requestGen == null) {
      requestGen = (connectorRequestGenRef.current[type] || 0) + 1;
      connectorRequestGenRef.current[type] = requestGen;
    } else if (connectorRequestGenRef.current[type] !== requestGen) {
      return;
    }

    // ROOT CAUSE #2 (asli wala, jo pehle wale fix se bhi nahi pakda gaya): diamond/loop-node
    // custom webfont mein text render karte hain. Session ki PEHLI hi baar jab yeh box banta hai,
    // browser turant fallback font se paint kar deta hai — us fallback-font rect ke 2 consecutive
    // frames aksar EQUAL hote hain (kyunki fallback font already load hai), isliye humara upar
    // wala stability-check galti se "settled" maan ke spawn kar deta hai. Kuch der baad jab asli
    // webfont load ho ke swap hota hai, text ki width ek hi discrete jump mein badal jaati hai
    // (kayi frames mein nahi, isliye stability-poll usse bilkul catch nahi kar sakta) — tick() phir
    // us NAYI width par snap karta hai. Yehi "sirf first appearance mein glitch" wala asli bug hai.
    // Fix: jab tak saare @font-face resources load na ho jayein, poora polling hi shuru mat karo —
    // fonts.ready ek hi baar resolve hota hai, agli baar (fonts already loaded) yeh check turant
    // (same-microtask) pass ho jaata hai, koi extra delay nahi padta.
    if (typeof document !== 'undefined' && document.fonts && document.fonts.status !== 'loaded') {
      document.fonts.ready.then(() => drawConnectorWhenReady(getFromEl, getToEl, type, triesLeft, prevRect, requestGen));
      return;
    }
    const fromEl = getFromEl(), toEl = getToEl();
    if (fromEl && toEl) {
      // terminal-dock abhi-abhi ISI render mein mount hua ho sakta hai (hidden se visible hote
      // waqt) — us exact frame par ref already non-null hota hai, lekin browser ka layout/paint
      // pass kabhi-kabhi ek frame peeche reh jaata hai, isliye getBoundingClientRect() abhi bhi
      // (0,0,0,0) jaisa "settle nahi hua" rect de sakta hai. Usi galat rect se connector draw
      // hote hi woh ek jhatke mein galat jagah se shuru ho ke turant sahi jagah snap karta hai —
      // yehi terminal ke fresh-mount wala one-time "glitch ke saath aata hai" wala bug tha. Isliye
      // sirf ref ke exist karne se santusht nahi, rect ke actually laid-out hone ka bhi wait karo.
      const rect = toEl.getBoundingClientRect();
      const laidOut = rect.width > 0 || rect.height > 0 || rect.top !== 0 || rect.left !== 0;
      // diamondRef/loopNodeRef jaise nodes apne CSS transition (`left .3s`) aur content-dependent
      // width ki wajah se terminal marker (static 1x1 point) se alag hain — fresh mount ke pehle
      // frame par rect "non-zero" toh mil sakta hai, lekin abhi transitional/not-yet-settled ho
      // sakta hai. Isliye sirf ek baar non-zero milna kaafi nahi — rect do consecutive frames mein
      // IDENTICAL hona chahiye tabhi "settled" maano, warna spawn mat karo, ek frame aur wait karo.
      const stable = prevRect
        && rect.top === prevRect.top && rect.left === prevRect.left
        && rect.width === prevRect.width && rect.height === prevRect.height;
      // Condition/loop targets are short-lived React nodes. Waiting for two
      // identical rAF rectangles can delay the actual connector spawn until the
      // next iteration has already replaced/unmounted the target. For these
      // ephemeral targets, start as soon as they are laid out; the connector
      // engine keeps the last valid geometry if React replaces the node later.
      const isEphemeralTarget = type === 'ifelse' || type === 'for' || type === 'while';
      if (laidOut && (stable || isEphemeralTarget)) {
        spawnDrawConnector(fromEl, toEl, type);
        return;
      }
      if (laidOut && triesLeft > 0) {
        requestAnimationFrame(() => drawConnectorWhenReady(getFromEl, getToEl, type, triesLeft - 1, rect, requestGen));
        return;
      }
    }
    if (triesLeft <= 0) {
      // retries khatam ho gaye — agar refs aakhir mein mil hi gaye the (bas rect kabhi confidently
      // "settled" nahi laga), tab bhi chup-chaap skip karne se behtar hai ki jo bhi rect ho usi se
      // draw kar do, warna line hi remove ho chuki ho toh (jaisa pehle tha) bilkul skip karo.
      if (fromEl && toEl) spawnDrawConnector(fromEl, toEl, type);
      return;
    }
    requestAnimationFrame(() => drawConnectorWhenReady(getFromEl, getToEl, type, triesLeft - 1, null, requestGen));
  }
  // Ephemeral condition/loop nodes are mounted by React as a consequence of the
  // setActiveCondition/setActiveLoop call immediately before a connector request.
  // Calling drawConnectorWhenReady synchronously in the same JS turn can therefore see
  // the PREVIOUS render's diamond/loop-node ref. That old ref is still connected, so the
  // normal readiness checks cannot tell that it belongs to the previous iteration.
  // Wait exactly one paint frame first; by then React has committed the new node and its
  // ref callback has installed the current DOM element. The existing generation guard
  // still handles a newer request arriving before this frame.
  function drawEphemeralConnectorWhenReady(getFromEl, getToEl, type) {
    const version = ++ephemeralConnectorVersionRef.current;
    pendingEphemeralConnectorRef.current = { getFromEl, getToEl, type, version };
  }

  // Layout effect is intentional here: refs are attached after React commits the new
  // condition/loop node, but before the browser paints. This prevents the very first
  // connector from becoming visible one paint late (the remaining iterations were
  // already stable). Keep the existing pending/generation logic unchanged.
  useLayoutEffect(() => {
    const pending = pendingEphemeralConnectorRef.current;
    if (!pending || pending.version !== ephemeralConnectorVersionRef.current) return;
    pendingEphemeralConnectorRef.current = null;
    drawConnectorWhenReady(pending.getFromEl, pending.getToEl, pending.type);
  }, [activeCondition, activeLoop]);

  // Function definition anchors are part of the complete code document, but keep the
  // same small readiness guard used by the other editor connectors so a freshly rendered
  // code edit cannot produce a zero-geometry first frame. Unlike ephemeral viz targets,
  // function-definition lines are persistent DOM rows, including when scrolled off-screen.
  function drawFunctionCallConnectorWhenReady(getFromEl, getToEl, triesLeft = 30, prevRect = null, requestGen = null) {
    if (requestGen == null) {
      requestGen = (connectorRequestGenRef.current.call || 0) + 1;
      connectorRequestGenRef.current.call = requestGen;
    } else if (connectorRequestGenRef.current.call !== requestGen) {
      return;
    }

    const fromEl = getFromEl();
    const toEl = getToEl();
    if (fromEl && toEl) {
      const fromRect = fromEl.getBoundingClientRect();
      const toRect = toEl.getBoundingClientRect();
      const laidOut = (r) => r.width > 0 || r.height > 0 || r.top !== 0 || r.left !== 0;
      const stable = prevRect
        && fromRect.top === prevRect.fromTop && fromRect.left === prevRect.fromLeft
        && toRect.top === prevRect.toTop && toRect.left === prevRect.toLeft
        && toRect.width === prevRect.toWidth && toRect.height === prevRect.toHeight;
      if (laidOut(fromRect) && laidOut(toRect) && (stable || triesLeft < 30)) {
        spawnFunctionCallConnector(fromEl, toEl);
        return;
      }
      if (triesLeft <= 0) {
        if (laidOut(fromRect) && laidOut(toRect)) spawnFunctionCallConnector(fromEl, toEl);
        return;
      }
      requestAnimationFrame(() => drawFunctionCallConnectorWhenReady(
        getFromEl, getToEl, triesLeft - 1,
        { fromTop: fromRect.top, fromLeft: fromRect.left, toTop: toRect.top, toLeft: toRect.left, toWidth: toRect.width, toHeight: toRect.height },
        requestGen
      ));
      return;
    }
    if (triesLeft <= 0) return;
    requestAnimationFrame(() => drawFunctionCallConnectorWhenReady(getFromEl, getToEl, triesLeft - 1, null, requestGen));
  }

  function resolveFunctionCallerLine(entry, entryIndex) {
    const explicit = [
      entry?.__callerLine,
      entry?.caller_line,
      entry?.callerLine,
      entry?.call_site_line,
      entry?.callSiteLine,
      entry?.call_line,
      entry?.callLine,
    ].find((v) => Number.isInteger(v));
    if (explicit != null) return explicit;

    const fn = entry?.function_name;
    if (!fn) return null;

    // Best case: the trace itself includes the call statement as the immediately preceding
    // execution entry. Only accept it when it really is a call to this exact function.
    const previous = entryIndex > 0 ? validLog[entryIndex - 1] : null;
    if (previous?.line != null) {
      const previousParsed = parseLine(entryLineText(linesRef.current, previous));
      if (previousParsed.type === 'call_stmt' && previousParsed.name === fn) return previous.line;
      const previousText = (linesRef.current[previous.line - 1] || '').trim();
      const escapedFn = fn.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      if (new RegExp(`(?:^|[^A-Za-z0-9_])${escapedFn}\\s*\\(`).test(previousText) && !/^def\s+/.test(previousText)) {
        return previous.line;
      }
    }

    // Live typing can produce the callee's `call` event before the call-site line itself has
    // ever appeared in the execution log. Fall back to the source call site. Prefer the
    // nearest source occurrence to the function definition; for a caller inside another
    // function, prefer occurrences inside that caller's body.
    const candidates = functionCallSitesRef.current[fn] || [];
    if (!candidates.length) return null;

    const callerFrame = activeCallStackRef.current[activeCallStackRef.current.length - 2] || null;
    const callerName = callerFrame?.name;
    if (callerName && functionDefinitionLinesRef.current[callerName] != null) {
      const callerDef = functionDefinitionLinesRef.current[callerName];
      const defRaw = linesRef.current[callerDef - 1] || '';
      const defIndent = defRaw.length - defRaw.trimStart().length;
      let end = linesRef.current.length;
      for (let i = callerDef; i < linesRef.current.length; i++) {
        const raw = linesRef.current[i];
        if (!raw.trim()) continue;
        const indent = raw.length - raw.trimStart().length;
        if (indent <= defIndent) { end = i; break; }
      }
      const insideCaller = candidates.filter((lineNo) => {
        if (lineNo <= callerDef || lineNo > end) return false;
        const raw = linesRef.current[lineNo - 1] || '';
        return raw.length - raw.trimStart().length > defIndent;
      });
      if (insideCaller.length) return insideCaller[0];
    }

    // Top-level caller / no caller metadata: choose the source occurrence closest to the
    // callee definition. This is stable for the common single-call case and, unlike the old
    // "previous log entry" guess, still works when live typing has not logged the call line.
    const defLine = functionDefinitionLinesRef.current[fn];
    if (defLine != null) {
      const topLevelCandidates = candidates.filter((lineNo) => {
        const raw = linesRef.current[lineNo - 1] || '';
        return raw.length - raw.trimStart().length === 0;
      });
      const pool = topLevelCandidates.length ? topLevelCandidates : candidates;
      // Same function ko kai baar call kiya ho (analyze(4), analyze(2), analyze(0)) toh N-th invocation
      // source ke N-th call-site se judti hai — sabke liye ek hi "closest to def" line nahi.
      if (!callerFrame && pool.length > 1 && entryIndex >= 0) {
        let nth = 0;
        for (let k = 0; k < entryIndex; k++) {
          const pe = validLog[k];
          if (pe?.function_name === fn && (pe.call_event === 'call' || pe.call_event === 'call+return') && (pe.call_depth ?? 1) === (entry.call_depth ?? 1)) nth += 1;
        }
        const sortedPool = [...pool].sort((x, y) => x - y);
        if (nth < sortedPool.length) return sortedPool[nth];
      }
      return pool.reduce((best, lineNo) =>
        Math.abs(lineNo - defLine) < Math.abs(best - defLine) ? lineNo : best,
        pool[0]
      );
    }
    return candidates[0];
  }

  // Print connector ko ref milte hi turant spawn mat karo. Terminal/marker mount hone ke
  // aas-paas DOM ref non-null ho sakta hai jabki uska screen position abhi previous layout
  // frame ka ho. Do consecutive animation frames par same target rect milne ka wait karo,
  // phir geometry snapshot karke connector chalao. Generation guard old retry chain ko
  // cancel karta hai, isliye later typing/another print purane request ko resurrect nahi
  // kar sakta.
  function drawPrintConnectorWhenReady(getFromEl, getToEl, triesLeft = 60, prevRect = null, requestGen = null, onDone = null) {
    // The readiness chain is allowed to run only for the current print generation.
    // Any editor keystroke bumps this generation during render.
    if (requestGen == null) {
      requestGen = (connectorRequestGenRef.current.print || 0) + 1;
      connectorRequestGenRef.current.print = requestGen;
    } else if (connectorRequestGenRef.current.print !== requestGen) {
      if (onDone) onDone();
      return;
    }

    const fromEl = getFromEl();
    const toEl = getToEl();

    if (fromEl && toEl) {
      const rect = toEl.getBoundingClientRect();
      // terminal marker 1x1/zero-size cursor ho sakta hai, isliye position ko bhi valid
      // layout signal maano.
      const laidOut = rect.width > 0 || rect.height > 0 || rect.top !== 0 || rect.left !== 0;
      const stable = prevRect
        && rect.top === prevRect.top && rect.left === prevRect.left
        && rect.width === prevRect.width && rect.height === prevRect.height;

      if (laidOut && stable) {
        console.debug('[PRINT-CONNECTOR] READY', { revision: codeRevisionRef.current, triesLeft });
        spawnPrintConnector(fromEl, toEl, onDone);
        return;
      }

      if (triesLeft <= 0) {
        // Last resort: target still exists, so use its latest geometry rather than leaving
        // a request hanging forever.
        if (laidOut) spawnPrintConnector(fromEl, toEl, onDone); else if (onDone) onDone();
        return;
      }

      requestAnimationFrame(() =>
        drawPrintConnectorWhenReady(getFromEl, getToEl, triesLeft - 1, laidOut ? rect : null, requestGen, onDone)
      );
      return;
    }

    if (triesLeft <= 0) { if (onDone) onDone(); return; }
    requestAnimationFrame(() =>
      drawPrintConnectorWhenReady(getFromEl, getToEl, triesLeft - 1, null, requestGen, onDone)
    );
  }

  // IMPORTANT: queuePrintConnector() is called from the normal executionLog effect,
  // which runs AFTER useLayoutEffect. The old implementation only flushed the pending
  // request from useLayoutEffect, so a freshly queued print connector could sit there
  // until the NEXT React render. Typing the next `print(` then accidentally flushed the
  // previous print's connector — exactly what the evidence video shows.
  //
  // Flush from requestAnimationFrame instead: by then the state updates caused by
  // playEntry() (consoleLines / terminal visibility) have committed, so the terminal
  // marker belongs to THIS print. The source line is re-validated at flush time so an
  // edit made before the frame can cancel the stale request.
  function flushPendingPrintConnector() {
    const pending = pendingPrintConnectorRef.current;
    if (!pending || pending.version !== printConnectorVersionRef.current) return;
    console.debug('[PRINT-CONNECTOR] FLUSH', { debugId: pending.debugId, revision: pending.codeRevision, currentRevision: codeRevisionRef.current, sourceLine: pending.sourceLine });

    // The request must belong to the CURRENT editor contents. Abort before touching DOM refs
    // if it was produced by an execution-log effect for an older code revision.
    if (pending.codeRevision !== codeRevisionRef.current) {
      if (pending.version === printConnectorVersionRef.current) pendingPrintConnectorRef.current = null;
      if (pending.onDone) pending.onDone();
      return;
    }

    if (pending.sourceLine != null) {
      const currentLine = linesRef.current[pending.sourceLine - 1] || '';
      if (parseLine(currentLine).type !== 'print') {
        pendingPrintConnectorRef.current = null;
        if (pending.onDone) pending.onDone();
        return;
      }
    }

    const fromEl = pending.getFromEl();
    const toEl = pending.getToEl();
    if (!fromEl || !toEl) {
      // Terminal may have just been mounted by showTerminalForOutput(). Give that
      // commit one more frame, but only the SAME request is allowed to retry.
      requestAnimationFrame(() => flushPendingPrintConnector());
      return;
    }

    pendingPrintConnectorRef.current = null;
    // Re-check the target across paint frames before snapshotting its geometry.
    drawPrintConnectorWhenReady(pending.getFromEl, pending.getToEl, 60, null, null, pending.onDone);
  }

  function queuePrintConnector(getFromEl, getToEl, eventKey = null, sourceLine = null, requestCodeRevision = codeRevisionRef.current, onDone = null) {
    const debugId = ++printDebugSeqRef.current;
    console.debug('[PRINT-CONNECTOR] QUEUE', { debugId, revision: requestCodeRevision, currentRevision: codeRevisionRef.current, sourceLine, eventKey });
    // Never queue a connector for a render that is already obsolete. This catches the stale
    // executionLog -> playback race before it even reaches requestAnimationFrame.
    if (requestCodeRevision !== codeRevisionRef.current) { if (onDone) onDone(); return; }
    if (eventKey != null) {
      if (drawnPrintEventKeysRef.current.has(eventKey)) return;
      drawnPrintEventKeysRef.current.add(eventKey);
    }
    const version = ++printConnectorVersionRef.current;
    pendingPrintConnectorRef.current = { getFromEl, getToEl, version, sourceLine, codeRevision: requestCodeRevision, debugId, onDone };
    requestAnimationFrame(() => flushPendingPrintConnector());
  }

  // terminal ab size mein khud kabhi nahi badalta (user hi drag se resize karta hai), isliye
  // print connector ko kisi resize ke settle hone ka wait nahi karna — seedha draw kar do.
  // Naam/signature purane call-sites ke saath compatible rakha hai (`resized` hamesha false).
  function syncTerminalSizeThenDraw(linesArrForSizing, drawFn) {
    drawFn();
    return false;
  }
  // print statement execute hote hi terminal khud appear ho jaana chahiye (agar abhi hidden hai) —
  // output chhota hai toh usual/default size mein khulta hai, bada hai toh utna size lekar khulta
  // hai (max cap ke andar). Agar terminal PEHLE SE hi visible hai (chahe button se ya pichle kisi
  // print se), toh uska size chhedte nahi — woh ab sirf user ke manual drag se badalta hai.
  function estimateTerminalHeightForLines(lines) {
    const ROW_H = 25;    // ek terminal line ka approx rendered height (font-size 13, line-height 1.9)
    const CHROME_H = 64; // head bar + body ka top/bottom padding milaake
    const needed = CHROME_H + lines.length * ROW_H;
    return Math.min(TERMINAL_MAX_H, Math.max(TERMINAL_DEFAULT_H, needed));
  }
  function showTerminalForOutput(lines) {
    if (terminalVisibleRef.current) return; // pehle se khula hai — chhedo mat
    const h = estimateTerminalHeightForLines(lines);
    terminalHeightRef.current = h;
    setTerminalHeight(h);
    terminalVisibleRef.current = true;
    setTerminalVisible(true);
  }
  // box ke "fly to permanent slot" trigger hone ke EXACT waqt call hota hai — apne fade-timer
  // (tickDeclareConnectors) pe bharosa karne ke bajaye, yahan force se saare abhi-active connector
  // paths hata dete hain. Pehle connector khud apne DRAW_MS+FADE_MS timer se fade hota tha aur box
  // alag SPAWN_MS timer se fly karta tha — dono independent timers thे, aur thodi si bhi drift
  // (StrictMode double-effect, tab background throttling, ya bas do timers ka natural jitter) ki
  // wajah se box apni jagah pahunch jaata tha jabki connector abhi bhi OLD (spawn) position ki taraf
  // poora bright dikh raha hota tha — "connector box ke peeche chhoot gaya" wala bug. Ab dono ek hi
  // hard sync point pe milte hain: jahan box fly karta hai, wahin connector guaranteed gayab bhi hota hai.
  function clearDeclareAnims() {
    declareAnims.current.forEach((a) => a.pathEl.remove());
    declareAnims.current.clear();
  }
  function clearFunctionCallAnims() {
    callAnims.current.forEach((a) => a.pathEl.remove());
    callAnims.current.clear();
  }
  // PAUSE ke instant pe in-flight connector lines (declare/operation/loop/condition/call/return) ko serialisable
  // form mein nikalo: endpoints ki logical keys (data-connector-target) + type + kitna elapsed ho chuka tha.
  // Pause ke dauraan startTime shift nahi hota, isliye (pauseStartedAt - startTime) hi exact progress hai.
  function captureConnectors() {
    const nowT = isPausedRef.current && pauseStartedAtRef.current != null ? pauseStartedAtRef.current : performance.now();
    const out = [];
    [declareAnims.current, callAnims.current].forEach((m) => {
      m.forEach((a) => {
        if (!a.fromKey || !a.toKey) return;
        const total = (a.drawMs ?? DRAW_MS) + (a.fadeMs ?? FADE_MS);
        const elapsed = a.frozen ? a.frozenElapsed : nowT - a.startTime;
        if (!(elapsed >= 0) || elapsed >= total) return;
        out.push({ fromKey: a.fromKey, toKey: a.toKey, type: a.connectorType, elapsed });
      });
    });
    return out;
  }
  // Refresh ke baad saved connectors ko usi progress par frozen dikhao. Elements React ke commit ke baad mount hote
  // hain, isliye har frame retry (max ~1s); jo mil jaye wo spawn, baaki chhod do.
  function restoreFrozenConnectors(list, triesLeft = 60) {
    if (!Array.isArray(list) || !list.length) return;
    const find = (k) => document.querySelector(`[data-connector-target="${k}"]`);
    const pending = [];
    list.forEach((c) => {
      const fromEl = find(c.fromKey), toEl = find(c.toKey);
      if (fromEl && toEl && svgFixedRef.current) spawnDrawConnector(fromEl, toEl, c.type, c.elapsed);
      else pending.push(c);
    });
    if (pending.length && triesLeft > 0) requestAnimationFrame(() => restoreFrozenConnectors(pending, triesLeft - 1));
  }
  // Frozen (restore hue) connectors Play/Visualise/code-edit par hat jaate hain — entry dobara replay hogi to wahi naya connector banayegi.
  function clearFrozenConnectors() {
    [declareAnims.current, callAnims.current].forEach((m) => {
      m.forEach((a, id) => { if (a.frozen) { a.pathEl.remove(); m.delete(id); } });
    });
  }
  function resolveConnectorEl(el, logicalKey) {
    // Prefer the currently rendered logical target. Pinning moves a component into the
    // centre by replacing its DOM node; resolving by identity every frame makes the
    // connector follow that new location instead of staying attached to the old node.
    if (logicalKey) {
      const current = document.querySelector(`[data-connector-target=\"${logicalKey}\"]`);
      if (current) return current;
    }
    return el?.isConnected ? el : (el || null);
  }

  function tickConnectorMap(animationMap, now) {
    animationMap.forEach((a, id) => {
      a.fromEl = resolveConnectorEl(a.fromEl, a.fromKey);
      a.toEl = resolveConnectorEl(a.toEl, a.toKey);
      // har frame anchors ki TAAZA screen position se path re-draw karo (getBoundingClientRect zoom/pan
      // ke current transform ko already account karta hai) — isse line hamesha dono boxes ko sahi jodti
      // rehti hai, chahe beech mein hi user zoom/pan kar de
      const fromCenter = centerOf(a.fromEl), toCenter = centerOf(a.toEl);
      if (fromCenter && toCenter) {
        const start = connectorPointOf(a.fromEl, toCenter) || fromCenter;
        const end = connectorPointOf(a.toEl, fromCenter) || toCenter;
        a.pathEl.setAttribute('d', drawRoutedConnector(start, end, a.fromEl, a.toEl, a.offset, a.connectorType));
        a.length = a.pathEl.getTotalLength();
      }
      // Source/target can be temporarily unmounted while React switches between
      // condition/loop iterations. Do not stop the connector animation here.
      // Keep its last valid geometry and let the connector finish normally.
      const elapsed = a.frozen ? a.frozenElapsed : now - a.startTime;
      const drawMs = a.drawMs ?? DRAW_MS, fadeMs = a.fadeMs ?? FADE_MS;
      if (elapsed <= drawMs) {
        const t = elapsed / drawMs;
        const eased = 1 - Math.pow(1 - t, 3);
        a.pathEl.style.strokeDasharray = a.length;
        a.pathEl.style.strokeDashoffset = a.length * (1 - eased);
        a.pathEl.style.opacity = 1;
      } else if (elapsed <= drawMs + fadeMs) {
        const t = (elapsed - drawMs) / fadeMs;
        a.pathEl.style.strokeDashoffset = 0;
        a.pathEl.style.opacity = 1 - t; // linear fade — ease-in-quad (1-t²) mein opacity pehle half tak ~75-100% rehta tha,
                                         // isliye connector "lingering" jaisa lagta tha aur phir last moment mein snap se gayab hota tha
      } else {
        a.pathEl.remove();
        animationMap.delete(id);
      }
    });
  }


  function tickDeclareConnectors() {
    tickConnectorMap(declareAnims.current, performance.now());
  }

  function tickFunctionCallConnectors() {
    tickConnectorMap(callAnims.current, performance.now());
  }

  /* ---------- browser refresh restore (current tab/session only) ---------- */
  useEffect(() => {
    if (refreshRestoredRef.current || !validLog.length) return;
    let saved = null;
    try { saved = JSON.parse(sessionStorage.getItem(REFRESH_STATE_KEY) || 'null'); } catch { saved = null; }
    if (!saved || saved.code !== code || !Number.isInteger(saved.entryIndex) || !saved.snapshot) return;

    const resumeEntryIndex = Math.max(0, Math.min(saved.entryIndex, validLog.length));
    animatedLogRef.current = validLog.slice(0, resumeEntryIndex);
    queuedLenRef.current = resumeEntryIndex;
    animQueueRef.current = [];
    animRunningRef.current = false;
    applyPending(saved.snapshot.pendingVars || {});
    setRevealedVars(saved.snapshot.revealedVars || {});
    setVarOrder(saved.snapshot.varOrder || []);
    setTempOrder(saved.snapshot.tempOrder || []);
    setTempValues(saved.snapshot.tempValues || {});
    setConsoleLines(saved.snapshot.consoleLines || []);
    consoleLinesRef.current = saved.snapshot.consoleLines || [];
    knownVarsRef.current = new Set(saved.snapshot.varOrder || []);
    // Function window / call stack / loop / condition bhi wapas — Play isi "entry-boundary" view se us entry ko replay karega.
    boundaryViewRef.current = saved.view || null;
    if (saved.view) applyViewState(saved.view);
    // Pause pe refresh hua: screen EXACTLY pause ke instant wali state mein wapas aaye (beech-entry ki partial state samet).
    const pv = saved.pausedView || null;
    if (pv) {
      applyViewState(pv);
      applyPending(pv.pendingVars || {});
      setRevealedVars(pv.revealedVars || {});
      setVarOrder(pv.varOrder || []);
      setTempOrder(pv.tempOrder || []);
      setTempValues(pv.tempValues || {});
      setConsoleLines(pv.consoleLines || []);
      consoleLinesRef.current = pv.consoleLines || [];
      knownVarsRef.current = new Set(pv.varOrder || []);
      setActiveOp(pv.activeOp || null);
      setSpawningVar(pv.spawningVar || null);
      markActiveLine(pv.activeLine ?? null);
      // pause ke instant pe khinchi connector lines wapas (usi progress par frozen)
      restoreFrozenConnectors(pv.connectors);
    }
    setManualMode(false);
    setStepCursor(allSteps.filter((st) => st.entryIndex < resumeEntryIndex).length);
    setIsPaused(false);
    liveEntryIndexRef.current = resumeEntryIndex;
    // Refresh ke baad hamesha: state restore ho (jahan ruke the wahin), lekin playback apne aap shuru na ho.
    // Sirf Play / Visualise se hi aage chalega; Reset se clear hoga.
    holdAfterRefreshRef.current = code;
    refreshRestoredRef.current = true;
  }, [code, validLog, allSteps]);

  // Pause / step-mode ka flag session record mein sync rakho, taaki refresh par pata chale ki run paused tha.
  // Step mode (manualMode) mein resume position bhi cursor se nikaalte hain (drain-loop wahan persist nahi karta).
  useEffect(() => {
    try {
      const saved = JSON.parse(sessionStorage.getItem(REFRESH_STATE_KEY) || 'null');
      if (!saved || saved.code !== code || !Array.isArray(saved.executionLog) || !saved.executionLog.length) return;
      if (manualMode && allSteps.length) {
        const cur = Math.min(stepCursor, allSteps.length);
        const ei = cur < allSteps.length ? allSteps[cur].entryIndex : validLog.length;
        const firstOfEntry = allSteps.findIndex((st) => st.entryIndex === ei);
        saved.entryIndex = ei;
        saved.snapshot = firstOfEntry > 0 ? allSteps[firstOfEntry - 1].after : (cur >= allSteps.length ? allSteps[allSteps.length - 1].after : EMPTY_SNAP);
        saved.paused = true;
        delete saved.pausedView; // manual step mein view alag tareeke se (snapshot se) restore hota hai
      } else {
        // hold abhi bhi active hai (refresh ke baad user ne Play/Visualise nahi dabaya) => dobara refresh par bhi paused hi rahe
        saved.paused = !!isPaused || holdAfterRefreshRef.current !== null;
        if (isPaused) {
          // Pause ke instant ki poori on-screen state — refresh par bilkul yahi wapas aani chahiye
          saved.pausedView = {
            revealedVars, varOrder, tempOrder, tempValues, consoleLines, pendingVars,
            activeOp, spawningVar, activeLine,
            callFrameStack: callFrameStack.map((f) => ({ ...f, printMessage: null, printSeq: null })),
            activeCallStack, recordedCalls,
            activeLoop: activeLoop ? { ...activeLoop, pulseActive: false } : null,
            activeCondition,
            connectors: captureConnectors(),
          };
        } else if (holdAfterRefreshRef.current === null) {
          delete saved.pausedView;
        }
      }
      sessionStorage.setItem(REFRESH_STATE_KEY, JSON.stringify(saved));
    } catch { /* ignore */ }
  }, [isPaused, manualMode, stepCursor, isAnimating]); // eslint-disable-line react-hooks/exhaustive-deps

  // Manual (Step Forward/Back) mode mein function window / call stack / loop / condition ka view bhi session record mein sync rakho —
  // persistRefreshState pehle manual mode mein view=null likhta tha, isliye refresh ke baad function window gayab ho jaati thi.
  useEffect(() => {
    if (!manualMode) return;
    try {
      const saved = JSON.parse(sessionStorage.getItem(REFRESH_STATE_KEY) || 'null');
      if (!saved || saved.code !== code || !Array.isArray(saved.executionLog) || !saved.executionLog.length) return;
      saved.view = captureLiveView();
      sessionStorage.setItem(REFRESH_STATE_KEY, JSON.stringify(saved));
    } catch { /* ignore */ }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [manualMode, stepCursor, callFrameStack, activeCallStack, recordedCalls, activeLoop, activeCondition]);

  /* ---------- playback: execution_log ko sequentially animate karo — sirf "Visualise" button dabane par ---------- */
  const prevReplayKey = useRef(replayKey);
  useEffect(() => {
    const isManualReplay = replayKey !== prevReplayKey.current || samplePendingRef.current;
    prevReplayKey.current = replayKey;
    if (isManualReplay || holdAfterRefreshRef.current !== code) { holdAfterRefreshRef.current = null; boundaryViewRef.current = null; clearFrozenConnectors(); } // Visualise / sample / code edit = hold khatam

    if (code.trim() === '' && editorClearPreserveRef.current) {
      // Editor Clear: animation panel + terminal jaisa hai waisa rehne do. Sirf chalti hui playback rok do
      // (jis code ki wo animation thi wo ab editor mein nahi hai) — koi visual state wipe nahi hoti.
      pausableClearTimeout(playTimer.current);
      playGenRef.current += 1;
      animQueueRef.current = []; animRunningRef.current = false;
      setIsPaused(false); setAnimating(false);
      return;
    }
    if (code.trim() === '') {
      // code sach mein khaali hai — poora reset theek hai, chahe manual mode mein ho ya na ho
      pausableClearTimeout(playTimer.current);
      playGenRef.current += 1; // sab kuch in-flight yahin invalidate karo
      animQueueRef.current = []; animRunningRef.current = false; queuedLenRef.current = 0; deferredLoopLinesRef.current.clear(); releasedLoopLinesRef.current.clear();
    clearPrintAnims();
      applyPending({}); setRevealedVars({}); setVarOrder([]); setConsoleLines([]); consoleLinesRef.current = [];
      setActiveOp(null); markActiveLine(null); setActiveCondition(null); setActiveLoop(null); setLoopPreview(null); setConditionPreview(null); deferredLoopLinesRef.current.clear(); releasedLoopLinesRef.current.clear(); loopPulseCounterRef.current = 0;
      setTempOrder([]); setTempValues({});
      // CALL STACK banner bhi yahin clear karo — warna baaki sab (variables, operations, loop/condition)
      // Reset pe gayab ho jaata hai lekin yeh akela screen pe atka reh jaata hai
      activeCallStackRef.current = []; setActiveCallStack([]); resetCallFrame();
      // CS-5.2: a fresh editor/reset means whatever was recorded belonged to a run that no longer
      // exists — clear the log (and its order counter) rather than let a stale flow linger and
      // silently blend into the next recording.
      recordedCallsRef.current = []; setRecordedCalls([]); recordOrderRef.current = 0;
      // CS-5.3: no recorded flow left to inspect once the log itself is cleared.
      setSelectedRecordedIdx(null);
      // Reset (handleReset seedha `code` empty kar deta hai, jo yahi effect trigger karta hai) pe
      // terminal bhi baaki sab ke saath poori tarah gayab ho jaana chahiye. Lekin agar editor sirf
      // user ke khud type/backspace karte karte khaali hua hai (Reset button nahi dabaya), toh
      // terminal ko chhedo mat — woh ek manual toggle hai, ismein user ne jo bhi print() likha/hataya
      // ho uske hisaab se apne aap flicker/hide nahi hona chahiye.
      if (explicitResetRef.current) {
        setTerminalVisible(false); terminalVisibleRef.current = false;
        setTerminalHeight(TERMINAL_DEFAULT_H); terminalHeightRef.current = TERMINAL_DEFAULT_H;
        explicitResetRef.current = false;
      }
      clearDeclareAnims(); clearPrintAnims(); drawnPrintEventKeysRef.current.clear(); drawnCallEventKeysRef.current.clear(); setSpawningVar(null); knownVarsRef.current = new Set();
      animatedLogRef.current = [];
      samplePendingRef.current = false;
      setManualMode(false); commitStepCursor(0); setIsPaused(false); setAnimating(false);
      return;
    }

    if (manualMode) {
      // Step Forward/Back mode active — sirf un buttons se hi state badlegi, jab tak "Visualise" na dabaya jaye
      pausableClearTimeout(playTimer.current);
      playGenRef.current += 1;
      animQueueRef.current = []; animRunningRef.current = false;
      setAnimating(false);
      return;
    }

    // IMPORTANT: jab completed `print("hello")` ko user `print(` / `print"` mein edit karta hai,
    // backend ka naya execution_log aksar TEMPORARILY EMPTY ho jata hai. Is case mein neeche wala
    // old `if (!validLog.length) return` purani print animation ko zinda chhod deta tha. Result:
    // user ko lagta tha ki purana connector NEWLY resurrect hua hai. Empty/invalid response ko
    // actual editor-decompletion maan kar sirf print connector state cancel karo.
    const prevLog = animatedLogRef.current;
    if (!validLog.length) {
      if (!isManualReplay && prevLog.length) {
        clearPrintAnims();
        pendingPrintConnectorRef.current = null;
        animQueueRef.current = animQueueRef.current.filter((e) => {
          const line = linesRef.current[e.line - 1] || '';
          return parseLine(line).type !== 'print';
        });
      }
      // koi bhi line successfully execute nahi hui (ya pehli hi line pe crash) —
      // purani visualization ko chhed mat karo, jaisi thi waisi rehne do; sirf stale print
      // connector ko upar cancel kiya gaya hai.
      return;
    }

    // pehle hi check kar lo ki backend ka yeh naya response asal mein NAYA hai ya sirf ek
    // duplicate/no-op (jaise sirf ek blank line/whitespace type hui, koi naya statement complete
    // nahi hua) — isi se tay hoga ki abhi chal rahi (pichli line ki) animation timers ko cancel
    // karna hai ya bilkul chhedna nahi hai
    const sameEntry = (a, b) =>
      a.line === b.line && a.output === b.output && JSON.stringify(a.variables) === JSON.stringify(b.variables);
    // print() abhi-abhi type hone par backend usse "valid" entry treat karta hai (output: null, empty).
    // jab tum quotes ke andar likhte ho, wahi SAME index output:null -> output:'hello' ban jaata hai —
    // yeh conceptually "edit" nahi, balki wahi statement pehli baar COMPLETE hua hai, isliye isse bhi
    // "newly completed" treat karo (append jaisa), taaki connector+terminal-fly chale, snap na ho
    const isPrintCompletion = (a, b) =>
      a.line === b.line && a.output == null && b.output != null && JSON.stringify(a.variables) === JSON.stringify(b.variables);
    const isPrintDecompletion = (a, b) =>
      a.line === b.line && a.output != null && b.output == null && JSON.stringify(a.variables) === JSON.stringify(b.variables);
    const isOnlyPrintDecompletion = validLog.length === prevLog.length &&
      prevLog.length > 0 && prevLog.every((e, i) => sameEntry(e, validLog[i]) || isPrintDecompletion(e, validLog[i]));
    const isAppendOnly = validLog.length >= prevLog.length &&
      prevLog.every((e, i) => sameEntry(e, validLog[i]) || isPrintCompletion(e, validLog[i]));
    const printCompletions = prevLog
      .map((e, i) => (validLog[i] && isPrintCompletion(e, validLog[i]) ? validLog[i] : null))
      .filter(Boolean);
    const hasChange = validLog.length > prevLog.length || printCompletions.length > 0;

    if (!isManualReplay && isAppendOnly && !hasChange) {
      // sach mein kuch badla hi nahi — jo bhi animation abhi chal rahi hai use bilkul mat chhedo
      return;
    }

    if (!isManualReplay && isOnlyPrintDecompletion) {
      // A completed print was edited back into an incomplete print(). This is an editor
      // state transition, NOT a new execution event. Cancel anything belonging to that
      // print line and do not replay its connector.
      const decompletedLines = new Set(
        prevLog.map((e, i) => isPrintDecompletion(e, validLog[i]) ? e.line : null).filter((n) => n != null)
      );
      animQueueRef.current = animQueueRef.current.filter((e) => !decompletedLines.has(e.line));
      if (pendingPrintConnectorRef.current?.sourceLine != null &&
          decompletedLines.has(pendingPrintConnectorRef.current.sourceLine)) {
        pendingPrintConnectorRef.current = null;
      }
      return;
    }

    // Yahan se aage teen cases bachte hain: (1) "Visualise" dabaya gaya (manual replay), (2) code
    // mein sach mein EDIT hua (purani line badli — isAppendOnly false), (3) sirf NAYI line(s) type
    // hui (isAppendOnly && hasChange). Sirf pehle do cases mein purane timers cancel karo. Teesre
    // case mein purani (pichli line ki) animation ko poora chalne do — warna jaise-hi agli line ka
    // backend response aata, pichli line ka box/connector beech mein hi kat jaata (isi wajah se
    // pehle sirf AAKHRI variable ki animation dikhti thi, baaki turant/bina-animation snap ho jaate)
    if (isManualReplay || !isAppendOnly) {
      pausableClearTimeout(playTimer.current);
      playGenRef.current += 1;
      animQueueRef.current = []; animRunningRef.current = false;
    }
    const myGen = playGenRef.current;
    // saare animation-timing setTimeouts is se guzarne chahiye — agar StrictMode ne is effect ko
    // phantom-mount kiya tha aur real mount baad mein aaya, toh phantom wale callbacks yahin chup-chaap
    // skip ho jaayenge (genRef aage badh chuka hoga), aur sirf REAL run ki animation chalegi
    const schedule = (fn, delay) => pausableSetTimeout(() => { if (playGenRef.current === myGen) fn(); }, delay);

    // ek single entry ka connector + reveal animation chalata hai, aur holdMs return karta hai.
    // isse manual replay ("movie") aur live-typing ke "sirf nayi line animate karo" — dono use karte hain.

    // naya variable ho toh: pehle canvas ke CENTER mein ek "spawn cell" dikhao (materialize hote hue),
    // thodi der baad usko hata ke asli box var-row (top-left) mein mount karo — dono ka layoutId same hai,
    // toh framer-motion khud FLIP animation compute karke "fly from center to top-left" dikha deta hai.
    // Agar variable pehle se exist karta hai, toh seedha value update karo (uska apna crossfade already hai).
    function revealVar(name, value, isNew, afterReveal, scheduleFn = schedule) {
      if (!isNew) {
        // connector ko PEHLE chalne do — box ki value tabhi update ho jab connector waqai
        // target tak pohoch jaaye. Pehle value turant update ho jaati thi aur connector uske
        // 40ms baad shuru hota tha, isliye fast typing mein box "already updated" dikhta tha
        // jab tak connector uss tak pohochta — ab dono sync mein hain.
        afterReveal?.(boxRefs.current[name]);
        scheduleFn(() => {
          setRevealedVars((v) => ({ ...v, [name]: value }));
          setVarOrder((ord) => (ord.includes(name) ? ord : [...ord, name]));
        }, DRAW_MS);
        return;
      }
      setSpawningVar({ name, value });
      // box abhi CENTER mein hai — creation connector isi waqt uss tak jaata hai, fly se PEHLE
      scheduleFn(() => afterReveal?.(spawnCellRef.current), SPAWN_CONNECTOR_DELAY);
      scheduleFn(() => {
        clearDeclareAnims();
        setSpawningVar(null);
        setRevealedVars((v) => ({ ...v, [name]: value }));
        setVarOrder((ord) => (ord.includes(name) ? ord : [...ord, name]));
      }, SPAWN_MS);
    }

    // A loop preview is allowed as soon as the header itself parses.
    //
    // Runtime LAP/pulse is DIFFERENT: it must wait until the user has actually
    // exited the loop's indentation scope. This matters for nested loops:
    //
    // for i in range(2):
    //     for j in range(2):
    //         print(j)
    //     x = 1          <- inner loop may now run
    // x = 2              <- only now may the parent loop run
    //
    // So merely seeing a valid body line is NOT enough. We require:
    //   1) at least one executable body line exists, AND
    //   2) a later non-empty line has indentation <= the loop header.
    const loopBodyReady = (loopLine) => {
      const headerRaw = linesRef.current[loopLine - 1] || '';
      const headerIndent = getIndent(headerRaw);
      let hasExecutableBody = false;
      let scopeClosed = false;

      for (let i = loopLine; i < linesRef.current.length; i++) {
        const raw = linesRef.current[i] || '';
        const isLastLine = i === linesRef.current.length - 1;

        // A Python editor commonly leaves the caret on an EMPTY line after the
        // user presses Enter inside the loop and then Backspace to dedent.
        // There is no next executable line to prove the scope is closed, but
        // the dedented blank line itself is the user's explicit scope-exit
        // gesture. Treat that terminal blank line as a real dedent boundary.
        if (!raw.trim()) {
          if (isLastLine && hasExecutableBody && getIndent(raw) <= headerIndent) {
            scopeClosed = true;
            break;
          }
          continue;
        }

        const indent = getIndent(raw);

        if (indent <= headerIndent) {
          scopeClosed = hasExecutableBody;
          break;
        }

        const parsedBody = parseLine(raw);
        if (parsedBody.type !== 'unknown' && parsedBody.type !== 'empty') {
          hasExecutableBody = true;
        }
      }

      return hasExecutableBody && (scopeClosed || pasteReleaseRef.current);
    };

    // A loop is allowed to RUN only after the OUTERMOST loop that contains it
    // has been closed by a real dedent. This is deliberately stricter than
    // `loopBodyReady(loopLine)`: in nested loops, leaving the inner indentation
    // is NOT enough. The parent loop must also be exited first.
    //
    // Example:
    //   for i in range(2):        <- parent
    //       for j in range(2):    <- inner
    //           print(j)
    //       x = 1
    //   x = 2                     <- only HERE may either loop run
    //
    // Variables/operations are still free to animate while the user is typing;
    // this gate applies to loop runtime animation (and therefore loop-owned prints).
    // NOTE: this also treats 'condition' (if/elif/else) scopes as gating blocks, not
    // just 'loop' scopes — an if/elif/else body follows the exact same "hold until
    // the user actually dedents out of it" rule as a loop body does. So a loop typed
    // inside an if-block waits for the OUTERMOST if/for/while that contains it, and
    // an if-block typed inside a loop likewise waits for that loop's dedent.
    const outermostEnclosingLoopLine = (loopLine) => {
      const scopes = scopeInfoRef.current.scopeOfLine[loopLine] || [];
      for (let i = 0; i < scopes.length; i++) {
        const meta = scopeInfoRef.current.scopeMeta[scopes[i]];
        if (meta?.kind === 'loop' || meta?.kind === 'condition') return meta.line;
      }
      return loopLine;
    };

    const loopRuntimeReady = (loopLine) => {
      if (loopLine == null) return false;
      const rootLoopLine = outermostEnclosingLoopLine(loopLine);
      return loopBodyReady(rootLoopLine);
    };

    // Return the nearest enclosing loop for a source line.
    // scopeOfLine is ordered outermost -> innermost, so walking backwards gives us
    // exactly the loop whose runtime animation controls a print statement. This is
    // important for nested loops: a print inside the inner loop waits for the inner
    // loop to be released, while a print after that inner loop (but still inside the
    // parent) waits for the parent loop.
    // Widened the same way as outermostEnclosingLoopLine: a print sitting directly
    // inside an if/elif/else body must be held by that condition's header line, not
    // just by an enclosing loop. Walking backwards (innermost -> outermost) still
    // gives the immediate controlling block; loopRuntimeReady's own outermost-gate
    // logic takes care of cascading up through further nesting.
    const nearestEnclosingLoopLine = (lineNo) => {
      const scopes = scopeInfoRef.current.scopeOfLine[lineNo] || [];
      for (let i = scopes.length - 1; i >= 0; i--) {
        const meta = scopeInfoRef.current.scopeMeta[scopes[i]];
        // match/case: print ka controller 'match' header hota hai, 'case ...:' line nahi.
        // Python 3.12 mein case lines trace mein aati hain (tab bhi yahi result), lekin kuch Python versions
        // mein case pattern lines ka line-event nahi aata -> case line kabhi deferred/released hoti hi nahi
        // aur print replay nahi hota. 'match' header har version mein log mein hota hai, isliye wahi controller.
        if (meta?.kind === 'condition' && /^case\s/.test(meta.label)) continue;
        if (meta?.kind === 'loop' || meta?.kind === 'condition') return meta.line;
      }
      return null;
    };

    // When a loop finally gets released, replay ONLY the loop-control events and
    // loop-owned prints. Variable/operation body events have already been allowed
    // to animate live while the user was typing. The replay must preserve the
    // ORIGINAL execution order, otherwise all loop pulses would happen first and
    // all prints afterwards instead of behaving like:
    //
    //   LAP 1 -> print -> LAP 2 -> print -> LAP 3 -> print
    //
    // For nested loops, the outermost-parent gate guarantees that every deferred
    // loop which is now eligible can be released together, and this source-order
    // filter naturally preserves the nesting/iteration order from execution_log.
    const collectReleasedLoopReplay = (sourceLog, queuedSignatures) => {
      const newlyReleased = new Set();

      [...deferredLoopLinesRef.current].forEach((loopLine) => {
        if (releasedLoopLinesRef.current.has(loopLine)) return;
        if (!loopRuntimeReady(loopLine)) return;
        newlyReleased.add(loopLine);
      });

      if (!newlyReleased.size) return [];

      const released = [];
      sourceLog.forEach((entry, idx) => {
        const parsedEntry = parseLine(entryLineText(linesRef.current, entry));

        let shouldReplay = false;
        let replayKind = null;

        if ((parsedEntry.type === 'loop' || parsedEntry.type === 'condition') && newlyReleased.has(entry.line)) {
          shouldReplay = true;
          replayKind = parsedEntry.type === 'loop' ? 'loop' : 'condition';
        } else if (parsedEntry.type === 'print' && entry.output != null) {
          const enclosingLoopLine = nearestEnclosingLoopLine(entry.line);
          if (enclosingLoopLine != null && newlyReleased.has(enclosingLoopLine)) {
            shouldReplay = true;
            replayKind = 'print';
          }
        }

        if (!shouldReplay) return;

        const sig = entrySig(entry);
        if (queuedSignatures.has(sig)) return;

        released.push({
          ...entry,
          __loopReplay: true,
          __sourceIndex: idx,
          __loopPrintReplay: replayKind === 'print',
          __loopReplayId: `loop:${idx}:${entry.line}:${entry.iteration ?? 'x'}:${entry.output ?? ''}`,
        });
        queuedSignatures.add(sig);
      });

      newlyReleased.forEach((loopLine) => {
        releasedLoopLinesRef.current.add(loopLine);
        deferredLoopLinesRef.current.delete(loopLine);
      });

      return released;
    };

    function playEntryBody(entry) {
      // Step Back/Forward old playback generation ko invalidate kar sakta hai.
      // Isliye is entry ke internal timers CURRENT generation se guarded rahenge.
      const entryGen = playGenRef.current;
      // Every visual connector is driven by the execution event that actually causes it.
      // In particular, the function-call connector belongs to the CALL-SITE entry
      // (`hello()` in main), not to the callee's first body line. That keeps the visual
      // sequence faithful to Python execution instead of trying to repair ordering with
      // arbitrary lead-in delays.
      const entrySchedule = (fn, delay) => pausableSetTimeout(() => {
        if (playGenRef.current === entryGen) fn();
      }, delay);
      const parsed = parseLine(entryLineText(linesRef.current, entry));

       // Keep a condition as the meaningful focus while its body executes.
       // Release it only when execution actually leaves that condition's scope.
       const currentScopes = scopeInfoRef.current.scopeOfLine[entry.line] || [];
       const activeCondScope = activeConditionRef.current?.scopeId;
       const isNewConditionHeader = parsed.type === 'condition';
       if (
         activeCondScope &&
         !currentScopes.includes(activeCondScope) &&
         !isNewConditionHeader
       ) {
         activeConditionRef.current = null;
         setActiveCondition(null);
       }
      let holdMs = 650;
      let iterationChanged = false;

      // loop bookkeeping — yeh cross-cutting hai, parsed.type ke dispatch se PEHLE chalta hai,
      // kyunki loop ke andar ki HAR line (header ho ya body) activeLoop ko zinda rakhti hai
      // (lap-counter + track dikhte rehna chahiye jab tak hum us loop ke andar hain), lekin
      // sirf HEADER-hit pe hi naya "pulse" trigger hota hai (body lines sirf counter update karti hain)
      // __deferBody entry sirf frame-push hai (loop header ka asli check clone entry pe aata hai) — iska iteration/pulse
      // gin'na double count ho jaata, isliye is entry ke liye loop bookkeeping skip.
      const entryIteration = entry.__deferBody ? null : (entry.iteration ?? null);
      const isHeader = parsed.type === 'loop';
      // Naya loop header khud card replace kar deta hai; baaki har entry pe pehle check karo ki purana loop card
      // ab bhi relevant hai ya execution us loop se bahar aa chuka hai (tab card hat jaata hai).
      const prevLoop = isHeader ? activeLoopRef.current : reconcileLoopCardForEntry(entry);
      const loopLineForEntry = isHeader ? entry.line : (prevLoop?.loopLine ?? null);
      const parsedLoopIsRuntimeReady = !!loopLineForEntry && loopRuntimeReady(loopLineForEntry);
      if (entryIteration != null && parsedLoopIsRuntimeReady) {
        const prev = prevLoop;
        iterationChanged = (prev?.iteration ?? null) !== entryIteration;
        const next = {
          loopLine: loopLineForEntry,
          blockType: isHeader ? parsed.kind : (prev?.blockType ?? null),
          iteration: entryIteration,
          loopVar: isHeader && parsed.kind === 'for' ? parsed.loopVar : (prev?.loopVar ?? null),
          loopVarValue: isHeader && parsed.kind === 'for' ? entry.variables?.[parsed.loopVar] : (prev?.loopVarValue ?? null),
          condition: isHeader && parsed.kind === 'while' ? stripAliases(entry.condition ?? parsed.condition) : (prev?.condition ?? null),
          conditionResult: isHeader && parsed.kind === 'while' ? entry.condition_result : (prev?.conditionResult ?? null),
          exit: !!entry.loop_exit,
          callDepth: isHeader ? (entry.call_depth ?? 0) : (prev?.callDepth ?? entry.call_depth ?? 0),
          // isHeader true hote hi counter ++ — guaranteed-unique key, isliye <circle key=...> HAR
          // header-hit pe zaroor remount hoga aur SMIL animateMotion fresh se replay karega.
          // (pehle yeh entryIteration pe based tha — agar backend do alag header-hits ke liye
          // same/undefined iteration bhej de toh key badalta hi nahi tha, aur circle remount na
          // hone ki wajah se animation sirf pehli baar chalti thi.)
          pulseKey: isHeader ? ++loopPulseCounterRef.current : (prev?.pulseKey ?? 0),
          pulseActive: isHeader,
        };
        setActiveLoop(next);
        activeLoopRef.current = next;
        if (isHeader) {
          entrySchedule(() => {
            if (activeLoopRef.current?.pulseKey === next.pulseKey) {
              const settled = { ...activeLoopRef.current, pulseActive: false };
              activeLoopRef.current = settled;
              setActiveLoop(settled);
            }
          }, LOOP_PULSE_MS);
        }
      } else if (entryIteration != null && isHeader && !parsedLoopIsRuntimeReady) {
        // Header was observed before the user left its indentation scope.
        // Remember the line so the live-typing effect can replay its real lap
        // events once the matching dedent appears.
        deferredLoopLinesRef.current.add(entry.line);
      }
      // NOTE: loop card ab execution ke loop se bahar nikalne par akela gayab nahi hota — warna baaki elements
      // (variables, ops...) reh jaate aur loop alag time pe hatta. Loop ab baaki sab ke saath hi jaata hai:
      // run-end (Setting OFF), naya run, Clear ya Reset par — sab ek saath, ek jaisi fade se.

      // ---- call-stack bookkeeping (INSTANT — connector/motion baad mein add hogi) ----
      // entry.call_event backend se aata hai: 'call' jab kisi function ki PEHLI line chal
      // rahi ho (frame push), 'return' jab uski AKHRI line ho (frame pop), 'call+return'
      // single-line function bodies ke liye (dono ek saath). depth se pata chalta hai
      // recursion mein hum kitne "andar" hain.
      if (entry.call_event === 'call' || entry.call_event === 'call+return') {
        const frame = {
          name: entry.function_name ?? null,
          depth: entry.call_depth ?? (activeCallStackRef.current.length + 1),
          parameters: entry.parameters ?? null,
          arguments: entry.arguments ?? null,
        };
        const next = [...activeCallStackRef.current, frame];
        activeCallStackRef.current = next;
        setActiveCallStack(next);
        // CS-5.2: every invocation (a 'call', or a 'call+return' single-line function body) is
        // one entry in the recording — logged in the order it actually occurs, independent of
        // when it later returns/pops. Hamesha automatic (koi toggle nahi).
        // CS-5.3: also tag the entry with this invocation's call-frame `id` (startCallFrame has
        // already pushed it onto callFrameStackRef by the time this bookkeeping runs, since it
        // fires earlier in the same call transition — see playEntry/startCallFrame) so that once
        // the call finishes, captureCallSnapshot can find this exact entry and fill in its
        // captured state (rows/returnValue). Until then, rows/returnValue are left empty.
        if (!replayActiveRef.current) {
          recordOrderRef.current += 1;
          const pushedFrame = callFrameStackRef.current[callFrameStackRef.current.length - 1];
          const recordedNext = [...recordedCallsRef.current, {
            order: recordOrderRef.current,
            id: pushedFrame ? pushedFrame.id : null,
            callerLine: pushedFrame ? (pushedFrame.callerLine ?? null) : null,
            depth: frame.depth,
            name: frame.name,
            state: 'running',
            rows: pushedFrame && pushedFrame.rows ? pushedFrame.rows.map((r) => ({ ...r })) : [],
            returnValue: undefined,
            hasReturn: false,
          }];
          recordedCallsRef.current = recordedNext;
          setRecordedCalls(recordedNext);
        }
      }
      // 'call+return' (single-line body, jaise `return x * x`) yahan pop NAHI hota: push aur pop ek hi
      // instant mein hone se frame Call Stack list mein kabhi render hi nahi hota tha. Uska pop neeche,
      // body + return animation ke baad schedule hota hai (call-frame panel ke popCallFrame ke saath).
      if (entry.call_event === 'return') {
        const next = activeCallStackRef.current.slice(0, -1);
        activeCallStackRef.current = next;
        setActiveCallStack(next);
      }

      // x = f(g(2)) + 1 jaisi call-assign: return ke baad ka expression compound-animation se chalta hai (neeche compound branch)
      const callExprSteps = (parsed.type === 'declare' && entry.__callAssign && !entry.__pureCall && !entry.__callFailed && !entry.__deferAssign)
        ? callExprStepsFor(parsed.expr, entry) : null;
      if (entry.__deferBody) {
        holdMs = 0; // sirf call/frame; condition ka diamond callee ke return ke baad (clone entry) chalega
      } else if (parsed.type === 'operation') {
        const valA = isNumericTok(parsed.opA) ? Number(parsed.opA) : Number(entry.variables?.[parsed.opA]);
        const valB = isNumericTok(parsed.opB) ? Number(parsed.opB) : Number(entry.variables?.[parsed.opB]);
        const resultVal = entry.variables?.[parsed.name];
        const isNewVar = !knownVarsRef.current.has(parsed.name);
        if (isNewVar) knownVarsRef.current.add(parsed.name);
        // literal operand (jaise `1` in i += 1) ka koi variable box nahi hota — isliye circle ke neeche ek dotted
        // CONST box dikhate hain (litA/litB), aur wahan se bhi core tak connector jaata hai.
        const opCopies = (isNumericTok(parsed.opA) || isNumericTok(parsed.opB)) ? { copyA: null, copyB: null }
          : selfUpdateCopies(
            parsed.opA, parsed.opB, parsed.name,
            lookupVarValue(executionLogRef.current, entry, parsed.opA),
            lookupVarValue(executionLogRef.current, entry, parsed.opB),
          );
        setActiveOp({
          opA: parsed.opA, valA, operator: parsed.operator, opB: parsed.opB, valB, resultName: parsed.name,
          litA: isNumericTok(parsed.opA) ? parsed.opA : null,
          litB: isNumericTok(parsed.opB) ? parsed.opB : null,
          copyA: opCopies.copyA, copyB: opCopies.copyB,
        });

        // Phase 1: dono operand VARIABLES se seedha operator ke circle (core) tak connector jaate hain
        // — code-line ke anchor se nahi, actual variable box se.
        // Order: pehla operand (A) pehle, OPERAND_GAP_MS baad doosra (B) — variable box ho ya CONST box.
        entrySchedule(() => {
          const core = coreRef.current;
          const el = (opCopies.copyA ? litRefs.current.A : null) || boxRefs.current[parsed.opA] || (isNumericTok(parsed.opA) ? litRefs.current.A : null);
          if (core && el) spawnDrawConnector(el, core, 'operation');
        }, 20);
        entrySchedule(() => {
          const core = coreRef.current;
          const el = (opCopies.copyB ? litRefs.current.B : null) || boxRefs.current[parsed.opB] || (isNumericTok(parsed.opB) ? litRefs.current.B : null);
          if (core && el) spawnDrawConnector(el, core, 'operation');
        }, 20 + OPERAND_GAP_MS);

        // Phase 2: result reveal hote hi, operator ke circle se ek single connector result-variable tak jaata hai
        entrySchedule(() => {
          revealVar(parsed.name, resultVal, isNewVar, (destRef) => {
            const core = coreRef.current;
            if (core && destRef) spawnDrawConnector(core, destRef, 'operation');
          }, entrySchedule);
        }, DRAW_MS + FADE_MS + 60 + OPERAND_GAP_MS);

        entrySchedule(() => setActiveOp(null), DRAW_MS + FADE_MS + DRAW_MS + FADE_MS + 120 + OPERAND_GAP_MS + (isNewVar ? SPAWN_MS : 0));
        holdMs = DRAW_MS + FADE_MS + DRAW_MS + FADE_MS + 300 + OPERAND_GAP_MS + (isNewVar ? SPAWN_MS : 0);
      } else if (parsed.type === 'compound' || callExprSteps) {
        // nested/parenthesized expression jaise c = c*(x+y):
        // AST ko post-order "steps" mein todo, har step apna khud ka
        // operand(s) -> core -> result(temp ya real box) cycle chalata hai,
        // aur agla step tabhi shuru hota hai jab pichla poora ho chuka ho.
        const steps = callExprSteps || buildCompoundSteps(parsed.ast);
        const computed = {}; // tempId -> JS-side computed value (sirf visual ke liye; final value backend se aata hai)
        const STEP_MS = DRAW_MS + FADE_MS + DRAW_MS + FADE_MS + 300 + OPERAND_GAP_MS; // ek step ka pura round-trip, single-operation jitna hi
        // final step hi asli variable ko write karta hai — isNew yahin upfront tay karo taaki holdMs sahi ho
        // call-assign mein x ka WAITING box pehle se screen pe hai — naya spawn nahi hota
        const isNewFinalVar = !callExprSteps && !knownVarsRef.current.has(parsed.name);
        if (!knownVarsRef.current.has(parsed.name)) knownVarsRef.current.add(parsed.name);

        const resolveVal = (src) => {
          if (src.kind === 'num') return src.value;
          if (src.kind === 'var') return Number(entry.variables?.[src.name]);
          if (src.kind === 'call') return Number(src.value);
          return computed[src.tempId];
        };
        const resolveRef = (src) => {
          if (src.kind === 'var') return boxRefs.current[src.name];
          if (src.kind === 'temp') return tempRefs.current[src.tempId];
          return null; // literal number — koi box screen pe nahi hai
        };
        const applyOp = (op, a, b) => {
          if (op === '+') return a + b;
          if (op === '-') return a - b;
          if (op === '*') return a * b;
          if (op === '/') return a / b;
          return a % b;
        };

        const runStep = (idx) => {
          if (idx >= steps.length) return;
          const step = steps[idx];
          const isFinal = idx === steps.length - 1;
          const valA = resolveVal(step.left);
          const valB = resolveVal(step.right);
          // aakhri step ka result hamesha backend se (authoritative), beech ke steps JS-computed
          const resultVal = isFinal ? Number(entry.variables?.[parsed.name]) : applyOp(step.op, valA, valB);
          computed[step.tempId] = resultVal;

          const stepCopies = (isFinal && step.left.kind === 'var' && step.right.kind === 'var')
            ? selfUpdateCopies(
              step.left.name, step.right.name, parsed.name,
              lookupVarValue(executionLogRef.current, entry, step.left.name),
              lookupVarValue(executionLogRef.current, entry, step.right.name),
            ) : { copyA: null, copyB: null };
          // function ka return value (`f()`) ek dotted copy box ban ke operand ki tarah dikhta hai
          const callCp = (src) => (src.kind === 'call' ? { name: src.label, val: src.value } : null);
          stepCopies.copyA = stepCopies.copyA || callCp(step.left);
          stepCopies.copyB = stepCopies.copyB || callCp(step.right);
          setActiveOp({
            opA: step.left.kind === 'var' ? step.left.name : null, valA,
            operator: step.op,
            opB: step.right.kind === 'var' ? step.right.name : null, valB,
            resultName: isFinal ? parsed.name : null,
            litA: numLit(step.left), litB: numLit(step.right),
            copyA: stepCopies.copyA, copyB: stepCopies.copyB,
          });

          // Phase 1: operand(s) (var box YA pichle step ka temp marker) se core tak connector
          entrySchedule(() => {
            const core = coreRef.current;
            if (!core) return;
            const refA = (stepCopies.copyA ? litRefs.current.A : null) || resolveRef(step.left) || (step.left.kind === 'num' ? litRefs.current.A : null);
            if (refA) spawnDrawConnector(refA, core, 'operation');
            // doosra operand OPERAND_GAP_MS baad (pehle A, phir B)
            entrySchedule(() => {
              const c2 = coreRef.current;
              const rB = (stepCopies.copyB ? litRefs.current.B : null) || resolveRef(step.right) || (step.right.kind === 'num' ? litRefs.current.B : null);
              if (c2 && rB) spawnDrawConnector(rB, c2, 'operation');
            }, OPERAND_GAP_MS);
            // jo temp marker(s) is step mein consume ho gaye, unhe connector ke baad hata do
            [step.left, step.right].forEach((src) => {
              if (src.kind === 'temp') {
                entrySchedule(() => {
                  setTempOrder((ord) => ord.filter((id) => id !== src.tempId));
                  setTempValues((v) => { const nv = { ...v }; delete nv[src.tempId]; return nv; });
                }, DRAW_MS + FADE_MS + OPERAND_GAP_MS);
              }
            });
          }, 20);

          // Phase 2: result reveal — final step ho toh asli variable box mein, warna naya temp marker
          entrySchedule(() => {
            if (isFinal && callExprSteps) {
              // result core se seedha waiting x box tak; value connector pahunchne ke baad hi milti hai
              const core = coreRef.current, dest = boxRefs.current[parsed.name];
              if (core && dest) spawnDrawConnector(core, dest, 'operation');
              entrySchedule(() => {
                setRevealedVars((v) => ({ ...v, [parsed.name]: resultVal }));
                setVarOrder((ord) => (ord.includes(parsed.name) ? ord : [...ord, parsed.name]));
                applyPending(pendingDone(pendingVarsRef.current, parsed.name));
              }, DRAW_MS);
            } else if (isFinal) {
              revealVar(parsed.name, resultVal, isNewFinalVar, (destRef) => {
                const core = coreRef.current;
                if (core && destRef) spawnDrawConnector(core, destRef, 'operation');
              }, entrySchedule);
            } else {
              setTempValues((v) => ({ ...v, [step.tempId]: resultVal }));
              setTempOrder((ord) => (ord.includes(step.tempId) ? ord : [...ord, step.tempId]));
              entrySchedule(() => {
                const core = coreRef.current;
                const destRef = tempRefs.current[step.tempId];
                if (core && destRef) spawnDrawConnector(core, destRef, 'operation');
              }, 40);
            }
          }, DRAW_MS + FADE_MS + 60 + OPERAND_GAP_MS);

          if (!isFinal) {
            entrySchedule(() => runStep(idx + 1), STEP_MS);
          } else {
            entrySchedule(() => setActiveOp(null), DRAW_MS + FADE_MS + DRAW_MS + FADE_MS + 120 + OPERAND_GAP_MS + (isNewFinalVar ? SPAWN_MS : 0));
          }
        };

        runStep(0);
        holdMs = steps.length * STEP_MS + 200 + (isNewFinalVar ? SPAWN_MS : 0);
      } else if (parsed.type === 'declare' && entry.__deferAssign) {
        // function ki pehli line call-assign hai: yahan sirf call-entry (frame) hai, assignment callee return ke baad
        holdMs = 0;
      } else if (parsed.type === 'declare' && entry.__callAssign && entry.__callFailed) {
        // callee error se return nahi hua — waiting box FAILED mark hota hai, value kabhi nahi milti
        applyPending(pendingFail(pendingVarsRef.current, parsed.name));
        holdMs = 400;
      } else if (parsed.type === 'declare' && entry.__callAssign) {
        // ASSIGN RESULT stage: call, body, return sab ho chuke. Pure `x = fn()` mein return connector already
        // x tak aa chuka hai; nested/expression mein (f(g(2)) + 1) final expression -> x connector chalta hai.
        const nm = parsed.name;
        const val = entry.variables?.[nm];
        knownVarsRef.current.add(nm);
        const lead = entry.__pureCall ? 40 : DRAW_MS;
        if (!entry.__pureCall) {
          const anchor = anchorRefs.current[entry.line];
          const dest = boxRefs.current[nm];
          if (anchor && dest) spawnDrawConnector(anchor, dest, 'declare');
        }
        entrySchedule(() => {
          setRevealedVars((v) => ({ ...v, [nm]: val }));
          setVarOrder((ord) => (ord.includes(nm) ? ord : [...ord, nm]));
          applyPending(pendingDone(pendingVarsRef.current, nm));
        }, lead);
        holdMs = lead + FADE_MS + 150;
      } else if (parsed.type === 'declare') {
        const val = entry.variables?.[parsed.name];
        const isNewVar = !knownVarsRef.current.has(parsed.name);
        if (isNewVar) knownVarsRef.current.add(parsed.name);
        revealVar(parsed.name, val, isNewVar, (destRef) => {
          const anchor = anchorRefs.current[entry.line];
          if (anchor && destRef) spawnDrawConnector(anchor, destRef, 'declare');
        }, entrySchedule);
        holdMs = (isNewVar ? SPAWN_MS : 0) + DRAW_MS + FADE_MS + 150;
      } else if (parsed.type === 'call_stmt') {
        // The source call-site is represented by the callee's call-event transition.
        // Keep this trace entry for bookkeeping, but do not draw a second connector.
        holdMs = 0;
      } else if (parsed.type === 'print' && entry.output != null) {
        const activeFrame = callFrameStackRef.current[callFrameStackRef.current.length - 1];
        const printMessage = String(entry.output);
        // "Printing..." box ab fixed timer se nahi hatta — woh connector ka SOURCE hai, isliye connector
        // poori tarah draw+fade hone ke BAAD hi hatega (onPrintDone). printSeq guard: agar isi frame mein
        // agla print aa gaya toh purane print ka callback naye box ko na hataye.
        const printSeq = ++printBoxSeqRef.current;
        const onPrintDone = () => {
          const f = callFrameStackRef.current.find((x) => x.id === activeFrame?.id);
          if (f && f.printSeq === printSeq) patchCallFrame(activeFrame.id, { printMessage: null, printSeq: null });
        };
        if (activeFrame) {
          patchCallFrame(activeFrame.id, { printMessage, printSeq });
          // safety net: connector kisi wajah se kabhi na bane toh box hamesha ke liye atka na rahe
          entrySchedule(onPrintDone, DRAW_MS + FADE_MS + 2500);
        }
        const nextLines = [...consoleLinesRef.current, entry.output];
        consoleLinesRef.current = nextLines;
        setConsoleLines(nextLines);
        showTerminalForOutput(nextLines);
        // print ka connector bhi ab wahi "draw" engine use karta hai jo declare/operation karte hain,
        // bas destination terminal ke andar ka marker hai. Terminal chhoti window mein fit ho raha hai toh
        // wahin tak fly karta hai; bada output ho toh pehle terminal expand hota hai, USKE BAAD connector
        // apni FINAL (settled) jagah tak jaata hai — beech resize mein target nahi hilta.
        syncTerminalSizeThenDraw(nextLines, () => {
          const printEventKey = `auto:${animatedLogRef.current.length - 1}:${entry.line}:${entry.output}`;
          // NOTE: yahan jaan-boojhkar 'codeRevision' (is effect-run ka closed-over, ab shaayad
          // stale ho chuka snapshot) pass nahi kar rahe. Yeh drain-loop khud lambe samay tak
          // zinda rehta hai (pause ke dauraan naya code type karne ke liye) — agar user isi beech
          // aur type karta hai, 'codeRevision' purana ho jaata hai jabki yeh print entry BILKUL
          // ABHI, sahi state ke against play ho raha hai. Revision argument omit karne se
          // queuePrintConnector apna default (codeRevisionRef.current — hamesha taaza) use karta
          // hai, taaki uska "obsolete render" staleness-check galti se is genuine connector ko na
          // gira de (jo pehle chup-chaap ho raha tha: terminal text turant update ho jaata tha
          // lekin line-se-terminal-tak wala connector/fly animation kabhi dikhta hi nahi tha).
          queuePrintConnector(
            () => (activeFrame ? callFramePrintRef.current : anchorRefs.current[entry.line]),
            () => resolveTerminalPrintTarget(nextLines.length - 1),
            printEventKey, entry.line, undefined, activeFrame ? onPrintDone : null
          );
        });
        holdMs = DRAW_MS + FADE_MS + 250 + 0 /* terminal ab manual-resize hai, auto-resize wait ki zaroorat nahi */;
      } else if (parsed.type === 'condition') {
        // if/elif/else — diamond decision node dikhao. 'else:' ka koi condition evaluate nahi hota
        // (CPython mein khud 'else:' line ka koi runtime event hi nahi hota — backend ne yeh entry
        // synthetically inject ki hai jab uska body execute hua), isliye woh sirf ek chhota
        // fallback flash leta hai, diamond nahi.
        if (parsed.kind === 'case') {
          // 'case ...:' trace line — sirf "tested" marker hai; matched/dim result match-header ke diamond
          // mein already dikh raha hai. Kuch draw nahi karna, isliye koi extra hold nahi.
          holdMs = 0;
        } else if (parsed.kind === 'match') {
          // switch/case: existing if/elif diamond spawn -> eval pause -> resolve flow, lekin TRUE/FALSE tags
          // ki jagah case chips. Matched case backend trace se aata hai (resolveSwitchFromTrace).
          const conditionScopeId = `L${entry.line}`;
          const sw = resolveSwitchFromTrace(linesRef.current, executionLogRef.current, executionLogRef.current.indexOf(entry));
          const matchedAny = sw.matchedLine != null;
          // reference-video jaisa switch flow: pill -> dot har case par -> CHECKING / NO MATCH / MATCHED (buildSwitchTimeline)
          const tl = buildSwitchTimeline(pickSwitchRows(sw.cases, sw.matchedLine).rows, sw.matchedLine);
          const nextCondition = {
            blockType: 'match', text: stripAliases(parsed.condition), subjectLabel: switchSubjectLabel(parsed.condition, entry.variables),
            result: null, resolved: false, scopeId: conditionScopeId, cases: sw.cases, matchedLine: sw.matchedLine, sw: tl.events[0].sw,
          };
          activeConditionRef.current = nextCondition;
          setActiveCondition(nextCondition);
          drawEphemeralConnectorWhenReady(() => anchorRefs.current[entry.line], () => diamondRef.current, 'ifelse');
          tl.events.slice(1).forEach((ev) => {
            entrySchedule(() => {
              setActiveCondition((c) => {
                if (!c || c.scopeId !== conditionScopeId) return c;
                const next = { ...c, sw: ev.sw, ...(ev.resolved ? { result: matchedAny, resolved: true } : {}) };
                activeConditionRef.current = next;
                return next;
              });
            }, ev.at);
          });
          holdMs = tl.totalMs;
          const matchPos = executionLogRef.current.indexOf(entry);
          const nextInSameSwitch = matchPos >= 0 && executionLogRef.current.slice(matchPos + 1).some((nextEntry) =>
            (scopeInfoRef.current.scopeOfLine[nextEntry.line] || []).includes(conditionScopeId)
          );
          if (!nextInSameSwitch) {
            entrySchedule(() => {
              activeConditionRef.current = null;
              setActiveCondition(null);
            }, holdMs - 60);
          }
        } else if (parsed.kind === 'else') {
          const conditionScopeId = `L${entry.line}`;
           const elseCondition = { blockType: 'else', text: null, result: true, resolved: true, scopeId: conditionScopeId };
           activeConditionRef.current = elseCondition;
           setActiveCondition(elseCondition);
          // declare/print jaisa hi drawn connector, line se else-fallback tag tak
          drawEphemeralConnectorWhenReady(() => anchorRefs.current[entry.line], () => diamondRef.current, 'ifelse');
          holdMs = COND_ELSE_MS;
          // pehle yahan COND_ELSE_MS - 60 pe hi null kar dete the — connector ke 410ms (DRAW_MS+FADE_MS)
          // poora hone se sirf ~20ms pehle, jo har else: hit pe hi ek tight race thi (diamond unmount
          // ho jaata connector ke apne aap fade-out se THODA pehle). Ab poora COND_ELSE_MS tak wait
          // karte hain — holdMs ke EXACT barabar — taaki diamond connector ke fully complete hone ke
          // baad hi unmount ho.
          entrySchedule(() => {
             activeConditionRef.current = null;
             setActiveCondition(null);
           }, COND_ELSE_MS);
        } else {
          const result = typeof entry.condition_result === 'boolean' ? entry.condition_result : null;
          const condText = stripAliases(entry.condition ?? parsed.condition);
          // Phase 1: diamond spawn hota hai condition text ke saath, abhi "unresolved" (neutral cyan)
          const conditionScopeId = `L${entry.line}`;
           const nextCondition = { blockType: parsed.kind, text: condText, result: null, resolved: false, scopeId: conditionScopeId };
           activeConditionRef.current = nextCondition;
           setActiveCondition(nextCondition);
          // isi Phase 1 mein connector bhi draw hota hai — code line se diamond tak (declare/print jaisa hi)
          drawEphemeralConnectorWhenReady(() => anchorRefs.current[entry.line], () => diamondRef.current, 'ifelse');
          // Phase 2: thodi der "eval" pause ke baad — result flash (green=true, red=false),
          // saath hi taken branch (TRUE/FALSE tag) glow up ho jaata hai
          // elif: connector arrival ke baad hi flash (COND_ELIF_EVAL_MS); if ka timing unchanged (COND_EVAL_MS)
          const evalMs = parsed.kind === 'elif' ? COND_ELIF_EVAL_MS : COND_EVAL_MS;
          entrySchedule(() => {
            setActiveCondition((c) => {
               if (!c) return c;
               const next = { ...c, result, resolved: true };
               activeConditionRef.current = next;
               return next;
             });
          }, evalMs);
          holdMs = evalMs + COND_HOLD_MS;
          const entryPos = executionLogRef.current.indexOf(entry);
          const nextInSameCondition = entryPos >= 0 && executionLogRef.current.slice(entryPos + 1).some((nextEntry) =>
            (scopeInfoRef.current.scopeOfLine[nextEntry.line] || []).includes(conditionScopeId)
          );
          if (!nextInSameCondition) {
            entrySchedule(() => {
               activeConditionRef.current = null;
              setActiveCondition(null);
            }, holdMs - 60);
          }
        }
      } else if (parsed.type === 'loop' && loopRuntimeReady(entry.line)) {
        // Real runtime header hit: NOW the preview becomes a live loop. One pulse = one
        // actual lap, and the loop/header connector is drawn for that execution event.
        holdMs = LOOP_PULSE_MS + (entry.loop_exit ? LOOP_EXIT_MS : 120);
        drawEphemeralConnectorWhenReady(() => anchorRefs.current[entry.line], () => loopNodeRef.current, parsed.kind === 'for' ? 'for' : 'while');
      }
      // naya lap kisi bhi line se trigger ho (header ya body), ball ko poora spin dikhane
      // ke liye itna time zaroor do — warna agla step turant aa ke animation cut kar deta hai
      if (iterationChanged && parsed.type !== 'loop') {
        holdMs = Math.max(holdMs, LOOP_PULSE_MS + (entry.loop_exit ? LOOP_EXIT_MS : 120));
      }
      // 'call+return': frame ko Call Stack list mein body + return animation tak dikhne do, phir hatao.
      // Frame object ki identity se filter karte hain (slice(0,-1) nahi) taaki nested/stale timer
      // ya beech mein reset hone par galat frame na hate.
      if (entry.call_event === 'call+return') {
        const stackFrame = activeCallStackRef.current[activeCallStackRef.current.length - 1];
        if (stackFrame) {
          pausableSetTimeout(() => {
            const next = activeCallStackRef.current.filter((f) => f !== stackFrame);
            activeCallStackRef.current = next;
            setActiveCallStack(next);
          }, holdMs + CALL_RETURN_MS - 40);
        }
      }
      // Return ke baad callee ke locals (y, result, `x · add`) ke var-row bhi hatao — frame pop ke saath hi
      // (holdMs abhi body-hold hai, isliye popCallFrame wala hi timing: holdMs + CALL_RETURN_MS - 40).
      if (entry.__dropLocals && entry.__dropLocals.length) {
        const gone = entry.__dropLocals;
        entrySchedule(() => {
          setRevealedVars((v) => { const nv = { ...v }; gone.forEach((n) => { delete nv[n]; }); return nv; });
          setVarOrder((ord) => ord.filter((n) => !gone.includes(n)));
          gone.forEach((n) => knownVarsRef.current.delete(n));
        }, holdMs + CALL_RETURN_MS - 40);
      }
      // Function RETURN: body ka animation khatam hone ke baad return value right-side port pe
      // aati hai, thodi der hold hoti hai, phir frame hat jaata hai.
      if (entry.call_event === 'return' || entry.call_event === 'call+return') {
        const topFrame = callFrameStackRef.current[callFrameStackRef.current.length - 1];
        if (topFrame) {
          const frameId = topFrame.id;
          const bodyMs = holdMs;
          const returnValue = entry.return_value ?? null;
          const returnCallerLine = topFrame.callerLine;
          const returnAssignName = topFrame.assignName ?? null;
          entrySchedule(() => {
            patchCallFrame(frameId, { phase: 'return', returnValue, hasReturn: true });
            // Wait for the return port to render in the return phase, then send the
            // value back to the exact caller line that invoked this frame.
            entrySchedule(() => {
              if (returnCallerLine == null || playGenRef.current !== entryGen) return;
              const returnPort = callFrameReturnRef.current;
              const callerAnchor = anchorRefs.current[returnCallerLine];
              // x = fn(...): return value waiting `x` box tak wapas aati hai; value x ko uske BAAD milti hai
              const waitingBox = returnAssignName ? boxRefs.current[returnAssignName] : null;
              if (returnPort && waitingBox) {
                spawnFunctionReturnConnector(returnPort, waitingBox);
                markActiveLine(returnCallerLine);
              } else if (returnPort && callerAnchor) {
                spawnFunctionReturnConnector(returnPort, callerAnchor);
                markActiveLine(returnCallerLine);
              }
            }, 40);
          }, bodyMs);
          entrySchedule(() => popCallFrame(frameId), bodyMs + CALL_RETURN_MS - 40);
          holdMs = bodyMs + CALL_RETURN_MS;
        }
      }
      return holdMs;
    }
    // Function invocation is a control-flow transition, not a normal body statement.
    // The backend marks the first executed line inside the callee with call_event='call'.
    // That event means: Python has reached the caller's hello() and is now transferring
    // control into def hello. Therefore the visual sequence must be: caller -> definition
    // connector, then callee body execution.
    // CALL pe execution frame banao: arguments -> parameters phases timers se chalte hain,
    // body phase ke baad existing body animations (variables/ops/loops/prints) frame ke andar
    // hi play hoti hain (frame unke peeche ka container hai, unhe touch nahi karta).
    function startCallFrame(entry, callerLine) {
      const gen = playGenRef.current;
      const callerText = callerLine != null ? (linesRef.current[callerLine - 1] || '') : '';
      const frame = {
        id: ++callFrameSeqRef.current,
        name: entry.function_name || 'function',
        rows: buildCallFrameRows(entry, callerText),
        phase: 'args', returnValue: undefined, hasReturn: false,
        callerLine,
        assignName: entry.__assignName ?? null, // x = fn(...) — return connector seedha waiting x box tak jaata hai
      };
      callFrameStackRef.current = [...callFrameStackRef.current, frame];
      setCallFrameStack(callFrameStackRef.current);
      setCallFrame(frame);
      pausableSetTimeout(() => { if (playGenRef.current === gen) patchCallFrame(frame.id, { phase: 'params' }); }, CALL_ARGS_MS);
      pausableSetTimeout(() => { if (playGenRef.current === gen) patchCallFrame(frame.id, { phase: 'body' }); }, CALL_INTRO_MS);
    }

    function playEntry(entry) {
      const isFunctionEntry = entry.call_event === 'call' || entry.call_event === 'call+return';
      if (!isFunctionEntry) return playEntryBody(entry);
      // x = fn(...): call shuru hote hi `x` WAITING box dikhao (value abhi nahi)
      if (entry.__pendingAssign) markPending(entry.__pendingAssign);

      const entryIndex = validLog.indexOf(entry);
      const callerLine = resolveFunctionCallerLine(entry, entryIndex);
      const calledFunction = entry.function_name;
      const definitionLine = calledFunction
        ? functionDefinitionLinesRef.current[calledFunction]
        : null;

      if (callerLine != null && definitionLine != null && callerLine !== definitionLine) {
        markActiveLine(callerLine);
        const callEventKey = `${calledFunction}:${callerLine}:${definitionLine}:${entry.line}:${entry.call_event}:${entry.iteration ?? ''}:${entry.call_depth ?? ''}:inv${entry.__inv ?? 0}`;
        if (!drawnCallEventKeysRef.current.has(callEventKey)) {
          drawnCallEventKeysRef.current.add(callEventKey);
          drawFunctionCallConnectorWhenReady(
            () => anchorRefs.current[callerLine],
            () => anchorRefs.current[definitionLine]
          );
        }

        const callHoldMs = DRAW_MS + FADE_MS + 120;
        const transitionGen = playGenRef.current;

        // Do not execute the callee body concurrently with the call connector.
        // The body starts only after the connector's draw+fade phase has completed,
        // and (new) after the frame's arguments -> parameters intro has played.
        pausableSetTimeout(() => {
          if (playGenRef.current !== transitionGen) return;
          startCallFrame(entry, callerLine);
        }, callHoldMs);
        pausableSetTimeout(() => {
          if (playGenRef.current !== transitionGen) return;
          markActiveLine(entry.line);
          playEntryBody(entry);
        }, callHoldMs + CALL_INTRO_MS);

        // Estimate the body's normal hold so the shared queue cannot advance to the
        // backend's source call-site bookkeeping entry while the body is still animating.
        const bodyParsed = parseLine(entryLineText(linesRef.current, entry));
        let bodyHoldMs = 650;
        if (bodyParsed.type === 'print' && entry.output != null) {
          bodyHoldMs = DRAW_MS + FADE_MS + 250;
        } else if (bodyParsed.type === 'declare' && !entry.__deferAssign) {
          const isNewVar = !knownVarsRef.current.has(bodyParsed.name);
          bodyHoldMs = (isNewVar ? SPAWN_MS : 0) + DRAW_MS + FADE_MS + 150;
        } else if (bodyParsed.type === 'operation') {
          const isNewVar = !knownVarsRef.current.has(bodyParsed.name);
          bodyHoldMs = DRAW_MS + FADE_MS + DRAW_MS + FADE_MS + 300 + OPERAND_GAP_MS + (isNewVar ? SPAWN_MS : 0);
        } else if (bodyParsed.type === 'compound') {
          const steps = buildCompoundSteps(bodyParsed.ast);
          const isNewVar = !knownVarsRef.current.has(bodyParsed.name);
          bodyHoldMs = steps.length * (DRAW_MS + FADE_MS + DRAW_MS + FADE_MS + 300 + OPERAND_GAP_MS)
            + 200 + (isNewVar ? SPAWN_MS : 0);
        }
        if (entry.call_event === 'call+return') bodyHoldMs += CALL_RETURN_MS;
        return callHoldMs + CALL_INTRO_MS + bodyHoldMs;
      }

      // Metadata fallback: if the trace does not give us enough information to draw the
      // control-flow transition, preserve the existing body animation instead of dropping it.
      // Frame phir bhi dikhta hai (intro body ke saath overlap karta hai, timing unchanged).
      startCallFrame(entry, callerLine);
      return playEntryBody(entry);
    }
    playEntryRef.current = playEntry;

    // Refresh ke baad (run paused tha): restored state jaisa hai waisa rahe, auto-start nahi. Play button (resumeFromStep)
    // yahin se aage chalayega, Visualise shuru se. playEntry upar define ho chuka hai isliye Play ke liye ready hai.
    if (holdAfterRefreshRef.current !== null) {
      pausableClearTimeout(playTimer.current);
      animQueueRef.current = []; animRunningRef.current = false;
      setAnimating(false);
      return;
    }

    if (isManualReplay) {
      // "Visualise" button YA naya sample select — poori file ka movie replay, shuru se.
      // Ab yeh apna alag idx-loop nahi chalata — poora validLog seedha SHARED animQueueRef mein
      // daal deta hai, aur wahi neeche wala ek-hi pause-aware drain-engine ise chalata hai. Isse
      // "Visualise" replay aur live-typing dono EK hi pipeline se guzarte hain: agar replay PAUSE
      // hote waqt beech mein hi ho aur user tab naya code type kare, abhi-tak-na-khela hua backlog
      // queue mein hi safe reh jaata hai (kyunki paused hone par shift nahi hota) aur naya-likha
      // statement uske PEECHE append ho jaata hai — Play dabane par dono, sahi sequence mein, poori
      // animation/connectors ke saath chalte hain, sirf terminal snap nahi hota.
      samplePendingRef.current = false; // is replay ne pending sample ko consume kar liya
      // Naya run (Visualise / sample) = Call Stack bhi fresh: pichhle run ke call records nahi rehne chahiye.
      // (Call Stack se kiya gaya single-function replay yahan se nahi guzarta reset ke liye — woh history rakhta hai.)
      if (!replayActiveRef.current) {
        recordedCallsRef.current = []; setRecordedCalls([]); recordOrderRef.current = 0;
        activeCallStackRef.current = []; setActiveCallStack([]); resetCallFrame();
        setSelectedRecordedIdx(null);
        setReplayNotice(null);
      }
      applyPending({}); setRevealedVars({}); setVarOrder([]); setConsoleLines([]); consoleLinesRef.current = [];
      setActiveOp(null); markActiveLine(null);
      activeLoopRef.current = null; setActiveLoop(null); // preserved loop of previous run must not leak into the fresh run
      activeConditionRef.current = null; setActiveCondition(null);
      setTempOrder([]); setTempValues({});
      clearDeclareAnims(); clearPrintAnims(); drawnPrintEventKeysRef.current.clear(); drawnCallEventKeysRef.current.clear(); setSpawningVar(null); knownVarsRef.current = new Set(); loopPulseCounterRef.current = 0;
      animatedLogRef.current = [];
      // Visualise is an intentional fresh replay, so a refresh during this movie resumes from entry 0.
      persistRefreshState(0, EMPTY_SNAP);
      animQueueRef.current = [...validLog];
      queuedLenRef.current = validLog.length; // yeh poora set ab queue mein hi hai, dobara push nahi karna
      animRunningRef.current = true;
      setAnimating(true);
      const step = () => {
        if (isPausedRef.current) { playTimer.current = schedule(step, 150); return; }
        const entry = animQueueRef.current.shift();
        if (!entry) {
          animRunningRef.current = false;
          persistRefreshState(validLog.length, validLog.length ? validLog[validLog.length - 1] ? allSteps[allSteps.length - 1].after : EMPTY_SNAP : EMPTY_SNAP);
          // Run finished: if the last loop already exited (e.g. a loop at the end of a function body),
          // nothing later clears it, so it stayed stuck on "FOR key = <last item> / LAP n". Clear it here.
          finishPlayback();
          return;
        }
        const entryIndex = validLog.indexOf(entry);
        const firstStepOfEntry = allSteps.findIndex((st) => st.entryIndex === entryIndex);
        const beforeEntry = firstStepOfEntry > 0 ? allSteps[firstStepOfEntry - 1].after : EMPTY_SNAP;
        persistRefreshState(entryIndex, beforeEntry);
        animatedLogRef.current = [...animatedLogRef.current, entry];
        const entryParsed = parseLine(entryLineText(linesRef.current, entry));
        const isIncompletePrintPlaceholder = entryParsed.type === 'print' && entry.output == null;
        const isFunctionEntry = entry.call_event === 'call' || entry.call_event === 'call+return';
        // Function-entry highlighting is owned by playEntry(): caller during transfer,
        // callee body after the call connector. A later source call-site trace entry is
        // bookkeeping only and must not overwrite that visual sequence.
        const isCallSiteBookkeeping = entryParsed.type === 'call_stmt';
        if (!isIncompletePrintPlaceholder && !isFunctionEntry && !isCallSiteBookkeeping) markActiveLine(entry.line);
        const holdMs = playEntry(entry);
        playTimer.current = schedule(() => {
          const nextEntryIndex = entryIndex + 1;
          const lastStepOfEntry = [...allSteps].reverse().find((st) => st.entryIndex === entryIndex);
          persistRefreshState(nextEntryIndex, lastStepOfEntry?.after || EMPTY_SNAP);
          step();
        }, holdMs);
      };
      playTimer.current = schedule(step, 120);
      // Jaan-boojhkar yahan koi cleanup return nahi kar rahe (append-branch jaisa hi) — yeh ab
      // shared, persistent drain loop hai (queue + animRunningRef refs mein rehta hai), isse
      // beech-mein naya code type hone (effect re-run) se cancel nahi hona chahiye, warna backlog
      // wahin atka reh jaata — bina kisi ko wapas start karne ke.
      return;
    }

    if (isAppendOnly && hasChange) {
      // ya toh bilkul nayi line(s) mili, ya koi print isi waqt complete hui — dono ko QUEUE mein
      // daalo, direct apna alag step-chain shuru mat karo. Pehle har effect-run (har naye variable
      // pe) apna khud ka step/idx closure bana leta tha aur `playTimer` sirf SABSE LATEST closure
      // ka timer track karta tha — purani closure ke andar ke lambe internal timeouts (SPAWN_MS
      // wale) untracked reh jaate aur baad mein fire ho ke abhi-active variable ki state cut kar dete
      // (isi se "jaldi-jaldi type karne pe hadbadi" + "settle hone ke baad glitch" dono aate the).
      // `queuedLenRef` se yeh bhi tay hota hai ki StrictMode ka phantom+real double-invoke same
      // entries do baar queue mein na daale.
      const freshCount = Math.max(0, validLog.length - queuedLenRef.current);
      const candidateEntries = [...printCompletions, ...validLog.slice(validLog.length - freshCount)];

      // Build the same gate used by the live-typing fallback here as well. Most
      // normal typing lands in this append-only branch, so loop deferral cannot live
      // only in the fallback path.
      const queuedSignatures = new Set(
        [...animatedLogRef.current, ...animQueueRef.current].map((e) => entrySig(e))
      );

      const releasedLoopEntries = collectReleasedLoopReplay(validLog, queuedSignatures);

      // A source-level declaration is a single visual act while live-typing, even though
      // the execution log contains one event for EVERY loop iteration. Once the declaration
      // line has animated once, later iteration copies of that same source line must not
      // replay the variable-spawn animation. (Operations/prints keep their own semantics.)
      const animatedOrQueuedDeclareLines = new Set(
        [...animatedLogRef.current, ...animQueueRef.current]
          .filter((e) => parseLine(entryLineText(linesRef.current, e)).type === 'declare')
          .map((e) => `${e.line}:${e.__inv ?? 0}`)
      );

      const newEntries = candidateEntries.filter((entry) => {
        const parsed = parseLine(entryLineText(linesRef.current, entry));

        // The source call-site line itself (`helo()`) is pure bookkeeping — the
        // callee's call_event='call' entry (kept below, NOT filtered out) is what
        // actually draws the caller->definition connector via playEntry(). Both
        // now flow through the same live-typing queue as declare/print/loop, so
        // the call connector appears the moment the call site is typed, not only
        // after pressing Visualise.
        if (parsed.type === 'call_stmt') return false;

        // Loop header: READY may exist while typing, but runtime waits for the
        // OUTERMOST enclosing loop to be exited. If it was released above, the
        // replay queue already owns it.
        if (parsed.type === 'loop') {
          if (!loopRuntimeReady(entry.line)) {
            deferredLoopLinesRef.current.add(entry.line);
            return false;
          }
          if (releasedLoopLinesRef.current.has(entry.line)) return false;
        }

        // if/elif/else: same hold-until-dedent rule as a loop header. The diamond
        // decision must not fire while the user is still typing/editing that
        // condition's body — only once they've actually left its indentation scope.
        if (parsed.type === 'condition') {
          if (!loopRuntimeReady(entry.line)) {
            deferredLoopLinesRef.current.add(entry.line);
            return false;
          }
          if (releasedLoopLinesRef.current.has(entry.line)) return false;
        }

        // A declaration line is visually animated ONCE while live-typing. The backend
        // may emit that same source line once per loop iteration; those duplicate execution
        // records are bookkeeping, not new declaration animations.
        if (parsed.type === 'declare') {
          const declKey = `${entry.line}:${entry.__inv ?? 0}`;
          if (animatedOrQueuedDeclareLines.has(declKey)) return false;
          animatedOrQueuedDeclareLines.add(declKey);
        }

        // Print inside a loop waits for that loop's runtime animation. Variables and
        // operations are intentionally NOT gated here, so they can keep animating
        // while the user is still writing the loop body.
        if (parsed.type === 'print' && entry.output != null) {
          const enclosingLoopLine = nearestEnclosingLoopLine(entry.line);
          if (enclosingLoopLine != null && !releasedLoopLinesRef.current.has(enclosingLoopLine)) return false;
        }

        const sig = entrySig(entry);
        if (queuedSignatures.has(sig)) return false;
        queuedSignatures.add(sig);
        return true;
      });

      queuedLenRef.current = validLog.length;
      const entriesToQueue = [...releasedLoopEntries, ...newEntries];
      if (entriesToQueue.length) animQueueRef.current.push(...entriesToQueue);
      // Ek print jab tak QUEUE mein pending hai (abhi play nahi hui), tab tak uska output:null
      // placeholder ho sakta hai. printCompletions sirf ALREADY PLAYED entries (animatedLogRef)
      // ke against detect hoti thi — agar print abhi bhi queue mein hi baithi thi (drain abhi
      // wahan tak pahuncha nahi), toh uska asli output kabhi patch nahi hota tha, aur wahi stale
      // null-output object play ho jaata (connector fire hi nahi hota — us print ka connector
      // sirf AGLE print ke time re-detect hoke, baar-baar duplicate queue hoke fire hota tha).
      // Yahan queue mein baithe har pending print ko uske validLog ke latest output se turant
      // patch kar do, taaki jab uski baari aaye tab tak woh hamesha up-to-date ho.
      if (animQueueRef.current.length) {
        animQueueRef.current = animQueueRef.current.map((qe) => {
          if (qe.output != null) return qe;
          const fresh = validLog.find((e) => e.line === qe.line && e.output != null);
          return fresh || qe;
        });
      }

      if (!animRunningRef.current && animQueueRef.current.length) {
        animRunningRef.current = true;
        setAnimating(true);
        const step = () => {
          if (isPausedRef.current) { playTimer.current = schedule(step, 150); return; }
          const entry = animQueueRef.current.shift();
          if (!entry) { finishPlayback(); return; }
          // isi waqt "played" mark karo — beech mein interrupt hua toh bhi yeh line dobara replay nahi hogi.
          // print-completion ke case mein purane (output:null) entry ko usi index pe REPLACE karo, append nahi
          const entryIndex = validLog.indexOf(entry);
          const firstStepOfEntry = allSteps.findIndex((st) => st.entryIndex === entryIndex);
          const beforeEntry = firstStepOfEntry > 0 ? allSteps[firstStepOfEntry - 1].after : EMPTY_SNAP;
          persistRefreshState(entryIndex, beforeEntry);
          const arr = animatedLogRef.current;
          const staleIdx = arr.findIndex((e) => e.line === entry.line && e.output == null);
          animatedLogRef.current = staleIdx !== -1
            ? arr.map((e, i) => (i === staleIdx ? entry : e))
            : [...arr, entry];
          // An incomplete print() entry is only a backend placeholder (output:null),
          // not an actual execution event. Do NOT light/flicker the editor line for it while
          // the user is still typing the print statement; the line should become active only
          // when the same print actually completes and produces output.
          const entryParsed = parseLine(entryLineText(linesRef.current, entry));
          const isIncompletePrintPlaceholder = entryParsed.type === 'print' && entry.output == null;
          const isFunctionEntry = entry.call_event === 'call' || entry.call_event === 'call+return';
          const isCallSiteBookkeeping = entryParsed.type === 'call_stmt';
          if (!isIncompletePrintPlaceholder && !isFunctionEntry && !isCallSiteBookkeeping) markActiveLine(entry.line);
          const holdMs = playEntry(entry);
          // entry poori settle hone par checkpoint ko NEXT entry boundary par advance karo.
          // Isse refresh bilkul current completed position se resume karega, na ki ek line pehle se.
          playTimer.current = schedule(() => {
            const nextEntryIndex = entryIndex + 1;
            const lastStepOfEntry = [...allSteps].reverse().find((st) => st.entryIndex === entryIndex);
            persistRefreshState(nextEntryIndex, lastStepOfEntry?.after || EMPTY_SNAP);
            step();
          }, holdMs);
        };
        playTimer.current = schedule(step, 50);
      }
      // note: yahan jaan-boojhkar koi cleanup return nahi kar rahe — drain loop ek shared,
      // persistent cheez hai (queue + running-flag refs mein), isse har naye keystroke pe cancel
      // karna hi asli overlap/glitch bug ki jad thi.
      return;
    }

    // LIVE-TYPING FALLBACK:
    // Backend execution_log kabhi-kabhi ek keystroke ke dauraan poora log rebuild karta hai
    // (ya ek moment ke liye empty hokar phir naya log deta hai). Us case mein `isAppendOnly`
    // false ho jaata tha aur neeche wala edit branch state ko snap kar deta tha — isliye normal
    // code-line connectors sirf explicit `Visualise` replay mein dikhte the.
    //
    // Live typing mein humein full movie replay nahi chahiye. Sirf execution timeline ke us
    // suffix ko queue karo jo pichhle actually-animated log se diverge hua hai. `playEntry()`
    // phir wahi normal declare/operation/condition/loop/function-call connector pipeline chalata
    // hai — function calls ab yahan se bypass NAHI hote; `call_stmt` (caller line, pure
    // bookkeeping) filter hota hai, lekin callee ka `call_event='call'` entry queue mein jaata
    // hai taaki uska caller->definition connector bhi typing ke turant baad hi draw ho.
    if (!isManualReplay && prevLog.length) {
      const sameTimelineEntry = (a, b) =>
        a?.line === b?.line &&
        a?.output === b?.output &&
        JSON.stringify(a?.variables) === JSON.stringify(b?.variables) &&
        a?.call_event === b?.call_event &&
        a?.function_name === b?.function_name &&
        a?.iteration === b?.iteration &&
        (a?.__inv ?? 0) === (b?.__inv ?? 0);

      let common = 0;
      while (common < prevLog.length && common < validLog.length && sameTimelineEntry(prevLog[common], validLog[common])) {
        common += 1;
      }

      if (common < validLog.length) {
        const queuedSignatures = new Set(
          [...animatedLogRef.current, ...animQueueRef.current].map((e) => entrySig(e))
        );
        // A loop header may have been observed while the user was still inside
        // its indentation block. Once a real dedent appears, release the saved
        // header events as a small replay queue. Body entries are NOT replayed:
        // their normal live animations were already allowed to run while typing.
        const releasedLoopEntries = collectReleasedLoopReplay(validLog, queuedSignatures);

        // Same source-line dedupe as the append-only path: a declaration is animated once
        // while live-typing, not once per execution/loop iteration.
        const animatedOrQueuedDeclareLines = new Set(
          [...animatedLogRef.current, ...animQueueRef.current]
            .filter((e) => parseLine(entryLineText(linesRef.current, e)).type === 'declare')
            .map((e) => `${e.line}:${e.__inv ?? 0}`)
        );

        const liveEntries = validLog.slice(common).filter((entry) => {
          const parsed = parseLine(entryLineText(linesRef.current, entry));
          // Same as the append-only branch above: only the bookkeeping call-site
          // line is skipped. The callee's call_event='call' entry is kept so its
          // connector animates live, the same as declare/print/loop already do.
          if (parsed.type === 'call_stmt') return false;
          // Loop headers are allowed to show READY immediately, but their runtime
          // LAP/pulse is held until the OUTERMOST loop scope is exited.
          if (parsed.type === 'loop') {
            if (!loopRuntimeReady(entry.line)) {
              deferredLoopLinesRef.current.add(entry.line);
              return false;
            }
            // If this loop was just released above, its runtime header events
            // are already represented by releasedLoopEntries. Do not queue the
            // same source events a second time.
            if (releasedLoopLinesRef.current.has(entry.line)) return false;
          }

          // Same hold-until-dedent rule for if/elif/else headers as for loop headers.
          if (parsed.type === 'condition') {
            if (!loopRuntimeReady(entry.line)) {
              deferredLoopLinesRef.current.add(entry.line);
              return false;
            }
            if (releasedLoopLinesRef.current.has(entry.line)) return false;
          }

          // A declaration is a one-time source-line animation during live typing, even if
          // execution_log repeats that line for multiple loop iterations.
          if (parsed.type === 'declare') {
            const declKey = `${entry.line}:${entry.__inv ?? 0}`;
            if (animatedOrQueuedDeclareLines.has(declKey)) return false;
            animatedOrQueuedDeclareLines.add(declKey);
          }

          // Prints inside a loop are special: variables/operations may animate
          // immediately while the user is still writing the loop body, but a print
          // belongs to the loop's runtime animation. Because nested loop runtime is
          // parent-gated, this print stays held until its controlling loop is released.
          if (parsed.type === 'print' && entry.output != null) {
            const enclosingLoopLine = nearestEnclosingLoopLine(entry.line);
            if (enclosingLoopLine != null && !releasedLoopLinesRef.current.has(enclosingLoopLine)) {
              return false;
            }
          }

          const sig = entrySig(entry);
          if (queuedSignatures.has(sig)) return false;
          queuedSignatures.add(sig);
          return true;
        });

        const entriesToQueue = [...releasedLoopEntries, ...liveEntries];
        if (entriesToQueue.length) {
          animQueueRef.current.push(...entriesToQueue);
          queuedLenRef.current = Math.max(queuedLenRef.current, validLog.length);

          if (!animRunningRef.current) {
            animRunningRef.current = true;
            setAnimating(true);
            const step = () => {
              if (isPausedRef.current) { playTimer.current = schedule(step, 150); return; }
              const entry = animQueueRef.current.shift();
              if (!entry) { finishPlayback(); return; }

              const entryIndex = Number.isInteger(entry?.__sourceIndex) ? entry.__sourceIndex : validLog.indexOf(entry);
              const firstStepOfEntry = allSteps.findIndex((st) => st.entryIndex === entryIndex);
              const beforeEntry = firstStepOfEntry > 0 ? allSteps[firstStepOfEntry - 1].after : EMPTY_SNAP;
              persistRefreshState(entryIndex, beforeEntry);
              if (!entry?.__loopReplay) {
                animatedLogRef.current = [...animatedLogRef.current, entry];
              }

              const entryParsed = parseLine(entryLineText(linesRef.current, entry));
              const isIncompletePrintPlaceholder = entryParsed.type === 'print' && entry.output == null;
              if (!isIncompletePrintPlaceholder) markActiveLine(entry.line);

              const holdMs = playEntry(entry);
              playTimer.current = schedule(() => {
                const nextEntryIndex = entryIndex + 1;
                const lastStepOfEntry = [...allSteps].reverse().find((st) => st.entryIndex === entryIndex);
                persistRefreshState(nextEntryIndex, lastStepOfEntry?.after || EMPTY_SNAP);
                step();
              }, holdMs);
            };
            playTimer.current = schedule(step, 50);
          }

          // The live suffix is now owned by the shared queue; do not fall through to the
          // snapshot/edit branch, because that branch intentionally bypasses connectors.
          return;
        }
      }
    }

    // beech mein edit hua (pehle se likhi line change hui) — poori replay confusing hoga, lekin
    // agar is edit se koi BILKUL NAYA variable naam saamne aaya hai (pehle kabhi exist nahi hua),
    // uske liye asli spawn+fly animation chalni chahiye — sirf value-update jaisa snap nahi.
    // Jo naam pehle se "known" the (chahe unki value badal gayi ho), woh turant naye value pe snap ho jaate hain.
    const finalVars = {};
    const order = [];
    const cLines = [];
    let lastPrintLine = null;
    // return ke baad callee ke locals final state mein nahi rehne chahiye (entry apni processing ke BAAD, agle iteration ke start pe drop)
    let dropPending = null;
    const applyDrop = () => {
      if (!dropPending) return;
      dropPending.forEach((n) => { delete finalVars[n]; const k = order.indexOf(n); if (k >= 0) order.splice(k, 1); });
      dropPending = null;
    };
    validLog.forEach((entry) => {
      applyDrop();
      dropPending = entry.__dropLocals || null;
      const parsed = parseLine(entryLineText(lines, entry));
      if (parsed.type === 'operation' || parsed.type === 'declare' || parsed.type === 'compound') {
        finalVars[parsed.name] = entry.variables?.[parsed.name];
        if (!order.includes(parsed.name)) order.push(parsed.name);
      } else if (parsed.type === 'print' && entry.output != null) {
        // Loop-owned prints are intentionally NOT part of the live snapshot.
        // They must appear only when the loop is released after the user dedents
        // outside the OUTERMOST loop. Otherwise a backend log rebuild would
        // bypass the queue gate and dump every iteration into the terminal early.
        const enclosingLoopLine = nearestEnclosingLoopLine(entry.line);
        if (enclosingLoopLine != null && !releasedLoopLinesRef.current.has(enclosingLoopLine)) return;
        cLines.push(entry.output);
        lastPrintLine = entry.line;
      }
    });
    applyDrop();
    const brandNewNames = order.filter((n) => !knownVarsRef.current.has(n));
    knownVarsRef.current = new Set(order); // ab sab "known" hain — agli baar sirf naye naam hi spawn+fly honge

    setConsoleLines(cLines); consoleLinesRef.current = cLines;
    // yeh "edit" branch pehle sirf consoleLines content update karta tha, terminal ki visibility ko
    // kabhi chhedta nahi tha — isliye agar (a) terminal kisi wajah se abhi hidden tha, ya (b) print()
    // line ko edit kiya gaya (naya line append nahi, balki maujooda line badli — jaise quotes ke andar
    // type karna), toh naya output bina terminal khole/bina connector ke chup-chaap update ho jaata tha,
    // jo "print likhne pe terminal/connector glitchy dikhna" wale bug ki jad thi. Ab print-output honay
    // par yeh bhi wahi guaranteed show+connector path leta hai jo normal append-case leta hai.
    // IMPORTANT: this branch is for EDITS to already-existing execution state, not
    // for a fresh print completion. Replaying the last print connector here resurrects
    // an old connector when a completed print("hello") is temporarily edited to
    // print( / print". Fresh print completion is handled only by the append-only path
    // above, where the execution event is queued exactly once.
    if (cLines.length) {
      showTerminalForOutput(cLines);
    }
    setActiveOp(null); markActiveLine(null);
    setTempOrder([]); setTempValues({});
    // Keep deferred loop headers/prints OUT of animatedLog. They are still waiting
    // for the real parent dedent, and marking them as animated here would make the
    // later release pass think they already played.
    animatedLogRef.current = validLog.filter((entry) => {
      const parsed = parseLine(entryLineText(linesRef.current, entry));
      if (parsed.type === 'loop' && !releasedLoopLinesRef.current.has(entry.line)) return false;
      if (parsed.type === 'print' && entry.output != null) {
        const enclosingLoopLine = nearestEnclosingLoopLine(entry.line);
        if (enclosingLoopLine != null && !releasedLoopLinesRef.current.has(enclosingLoopLine)) return false;
      }
      return true;
    });
    queuedLenRef.current = validLog.length; // yeh block khud spawn+fly (brandNewNames) ya snap chala raha hai, shared queue ko dobara inhe push nahi karna

    if (brandNewNames.length === 0) {
      // koi bhi naya naam nahi — sirf values/order snap karo, spawn ki zaroorat nahi
      clearDeclareAnims(); setSpawningVar(null);
      applyPending({});
      setRevealedVars(finalVars);
      setVarOrder(order);
      return;
    }

    // pehle se known variables turant apni nayi value pe snap ho jaate hain (koi animation nahi)
    const restOrder = order.filter((n) => !brandNewNames.includes(n));
    const restVars = {};
    restOrder.forEach((n) => { restVars[n] = finalVars[n]; });
    clearDeclareAnims(); setSpawningVar(null);
    applyPending({});
    setRevealedVars(restVars);
    setVarOrder(restOrder);

    // naye naam ek-ek karke spawn+fly karte hain (center → apni slot), apni source-line se connector ke saath
    let i = 0;
    const spawnNext = () => {
      if (i >= brandNewNames.length) return;
      const name = brandNewNames[i];
      const srcEntry = validLog.find((e) => {
        const p = parseLine(entryLineText(lines, e));
        return (p.type === 'declare' || p.type === 'operation' || p.type === 'compound') && p.name === name;
      });
      const srcLine = srcEntry ? srcEntry.line : null;
      const srcType = srcEntry ? parseLine(entryLineText(lines, srcEntry)).type : 'declare';
      const connType = (srcType === 'operation' || srcType === 'compound') ? 'operation' : 'declare';
      revealVar(name, finalVars[name], true, (destRef) => {
        const anchor = srcLine ? anchorRefs.current[srcLine] : null;
        if (anchor && destRef) spawnDrawConnector(anchor, destRef, connType);
      });
      i++;
      playTimer.current = schedule(spawnNext, SPAWN_MS + 100);
    };
    playTimer.current = schedule(spawnNext, 90);
    return () => pausableClearTimeout(playTimer.current);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [executionLog, validLog, replayKey]);

  /* ---------- manual Step Forward / Step Back — animation ko user ke control mein le aata hai ---------- */
  const refFor = (src, side, cps) => {
    if (cps && (side === 'A' ? cps.copyA : cps.copyB)) return litRefs.current[side] || null; // variable ki dotted copy box
    if (src.kind === 'call') return litRefs.current[side] || null; // function return value ki dotted copy box
    return src.kind === 'var' ? boxRefs.current[src.name] : src.kind === 'temp' ? tempRefs.current[src.tempId] : src.kind === 'num' ? (litRefs.current[side] || null) : null;
  };
  // manual step ke liye self-update copies — operand ki value us step se PEHLE ki snapshot (`before`) se
  // value ka source: us step ki execution-log entry (loop variable / function parameter ka koi var-row nahi hota, isliye
  // revealedVars mein woh milta hi nahi — pehle yahan `undefined` dikhta tha). Log mein na mile toh revealedVars fallback.
  const stepOpCopiesBase = (step, snap) => {
    if (!(step.isFinal && step.left.kind === 'var' && step.right.kind === 'var')) return { copyA: null, copyB: null };
    const ent = validLog[step.entryIndex];
    const pick = (name) => {
      const v = ent ? lookupVarValue(validLog, ent, name) : undefined;
      return v !== undefined ? v : snap?.revealedVars?.[name];
    };
    return selfUpdateCopies(step.left.name, step.right.name, step.name, pick(step.left.name), pick(step.right.name));
  };

  const stepOpCopies = (step, snap) => {
    const base = stepOpCopiesBase(step, snap);
    const cc = (src) => (src && src.kind === 'call' ? { name: src.label, val: src.value } : null);
    return { copyA: base.copyA || cc(step.left), copyB: base.copyB || cc(step.right) };
  };

  const stepForward = useCallback(() => {
    if (stepBusyRef.current) return;
    manualStepGenRef.current += 1;
    // Agar abhi tak manual mode mein nahi the (matlab auto-play chal/pause ho raha tha), stepCursor
    // stale (ya 0) pada hoga — usko auto-play ne ab tak jitni entries actually animate ki hain
    // (animatedLogRef) unke hisaab se sync karo, taaki Step Forward wahin se continue kare jahan
    // pause hua tha, shuru se dobara na chale.
    const cursor = manualMode ? stepCursorRef.current : allSteps.filter((s) => s.entryIndex < animatedLogRef.current.length).length;
    if (cursor >= allSteps.length) return;
    if (!manualMode) {
      // Pause ke baad manual step lene par sirf top-level timer nahi, playEntry ke
      // internal timers bhi cancel hone chahiye. Warna Step Back ke baad purane
      // connector/box callbacks nayi state ke upar fire karte hain.
      clearAllPausableTimers();
      playGenRef.current += 1;
      pausableClearTimeout(playTimer.current);
      clearDeclareAnims(); clearPrintAnims();
      pendingPrintConnectorRef.current = null;
      pendingEphemeralConnectorRef.current = null;
      setManualMode(true); setIsPaused(false); setAnimating(false); commitStepCursor(cursor);
    }
    const step = allSteps[cursor];
    const before = cursor - 1 >= 0 ? allSteps[cursor - 1].after : EMPTY_SNAP;
    stepBusyRef.current = true;
    markActiveLine(step.line);
    if (step.kind !== 'declare' && !step.callAssign) applyPending(step.after.pendingVars || {}); // declare apna pending apne reveal ke saath hataata hai (call-assign op bhi: waiting x connector ke baad hatta hai)
    if (step.kind !== 'loop') reconcileLoopCardForEntry(validLog[step.entryIndex]); // loop se bahar nikalte hi uska card hatao

    if (step.kind === 'loop') {
      // Manual Step Forward must be able to replay a loop header exactly like auto-play.
      // allSteps now contains loop headers, so they are no longer silently skipped.
      const loopState = {
        blockType: step.blockType, iteration: step.iteration,
        loopVar: step.loopVar, loopVarValue: step.loopVarValue,
        condition: step.condition, conditionResult: step.conditionResult,
        exit: step.exit, pulseKey: ++loopPulseCounterRef.current, pulseActive: true,
      };
      activeLoopRef.current = loopState;
      setActiveLoop(loopState);
      stTimeout(() => {
        if (activeLoopRef.current?.pulseKey === loopState.pulseKey) {
          const settled = { ...activeLoopRef.current, pulseActive: false };
          activeLoopRef.current = settled;
          setActiveLoop(settled);
        }
      }, LOOP_PULSE_MS);
      drawEphemeralConnectorWhenReady(() => anchorRefs.current[step.line], () => loopNodeRef.current, step.blockType === 'for' ? 'for' : 'while');
      stTimeout(() => {
        const nextAtomic = allSteps[cursor + 1];
        const completedEntry = !nextAtomic || nextAtomic.entryIndex !== step.entryIndex;
        const checkpoint = completedEntry
          ? { entryIndex: step.entryIndex + 1, snapshot: step.after }
          : refreshBoundaryForStep(cursor);
        persistRefreshState(checkpoint.entryIndex, checkpoint.snapshot);
        commitStepCursor((c) => c + 1); stepBusyRef.current = false;
      }, LOOP_PULSE_MS + (step.exit ? LOOP_EXIT_MS : 120));
    } else if (step.kind === 'declare') {
      const isNewVar = !before.varOrder.includes(step.name) && !(before.pendingVars && before.pendingVars[step.name]);
      const finishDeclare = (skipConnector) => {
        applyPending(step.after.pendingVars || {});
        setRevealedVars(step.after.revealedVars);
        setVarOrder(step.after.varOrder);
        knownVarsRef.current = new Set(step.after.varOrder);
        stTimeout(() => {
          if (!skipConnector) {
            const anchor = anchorRefs.current[step.line];
            if (anchor && boxRefs.current[step.name]) spawnDrawConnector(anchor, boxRefs.current[step.name], 'declare');
          }
          stTimeout(() => {
            {
              const nextAtomic = allSteps[cursor + 1];
              const completedEntry = !nextAtomic || nextAtomic.entryIndex !== step.entryIndex;
              const checkpoint = completedEntry
                ? { entryIndex: step.entryIndex + 1, snapshot: step.after }
                : refreshBoundaryForStep(cursor);
              persistRefreshState(checkpoint.entryIndex, checkpoint.snapshot);
            }
            commitStepCursor((c) => c + 1); stepBusyRef.current = false;
          }, DRAW_MS + FADE_MS + 150);
        }, 40);
      };
      if (isNewVar) {
        setSpawningVar({ name: step.name, value: step.after.revealedVars[step.name] });
        // box abhi CENTER mein hai — connector isi waqt uss tak, fly hone se PEHLE
        stTimeout(() => {
          const anchor = anchorRefs.current[step.line];
          if (anchor && spawnCellRef.current) spawnDrawConnector(anchor, spawnCellRef.current, 'declare');
        }, SPAWN_CONNECTOR_DELAY);
        stTimeout(() => { clearDeclareAnims(); setSpawningVar(null); finishDeclare(true); }, SPAWN_MS);
      } else {
        finishDeclare(false);
      }
    } else if (step.kind === 'condition') {
      // if/elif ke liye pehle "eval pause" (diamond neutral cyan), phir result flash (green/red) +
      // taken branch glow, TABHI agli step pe aage badhna — playEntry (auto-play) jaisa hi flow
      if (step.blockType === 'else') {
        setActiveCondition({ blockType: 'else', text: null, result: true, resolved: true });
        drawEphemeralConnectorWhenReady(() => anchorRefs.current[step.line], () => diamondRef.current, 'ifelse');
        stTimeout(() => {
          setActiveCondition(null);
          {
            const nextAtomic = allSteps[cursor + 1];
            const completedEntry = !nextAtomic || nextAtomic.entryIndex !== step.entryIndex;
            const checkpoint = completedEntry
              ? { entryIndex: step.entryIndex + 1, snapshot: step.after }
              : refreshBoundaryForStep(cursor);
            persistRefreshState(checkpoint.entryIndex, checkpoint.snapshot);
          }
          commitStepCursor((c) => c + 1);
          stepBusyRef.current = false;
        }, COND_ELSE_MS);
      } else if (step.blockType === 'match') {
        // switch/case: auto-play wala hi timeline, manual step mein bhi (ek step = poora switch animation)
        const tl = buildSwitchTimeline(pickSwitchRows(step.cases, step.matchedLine).rows, step.matchedLine);
        setActiveCondition({ blockType: 'match', text: step.text, subjectLabel: step.subjectLabel, result: null, resolved: false, cases: step.cases, matchedLine: step.matchedLine, sw: tl.events[0].sw });
        drawEphemeralConnectorWhenReady(() => anchorRefs.current[step.line], () => diamondRef.current, 'ifelse');
        tl.events.slice(1).forEach((ev) => {
          stTimeout(() => {
            setActiveCondition((c) => (c ? { ...c, sw: ev.sw, ...(ev.resolved ? { result: step.result, resolved: true } : {}) } : c));
          }, ev.at);
        });
        stTimeout(() => {
          setActiveCondition(null);
          {
            const nextAtomic = allSteps[cursor + 1];
            const completedEntry = !nextAtomic || nextAtomic.entryIndex !== step.entryIndex;
            const checkpoint = completedEntry
              ? { entryIndex: step.entryIndex + 1, snapshot: step.after }
              : refreshBoundaryForStep(cursor);
            persistRefreshState(checkpoint.entryIndex, checkpoint.snapshot);
          }
          commitStepCursor((c) => c + 1);
          stepBusyRef.current = false;
        }, tl.totalMs);
      } else {
        setActiveCondition({ blockType: step.blockType, text: step.text, result: null, resolved: false, cases: step.cases, matchedLine: step.matchedLine });
        drawEphemeralConnectorWhenReady(() => anchorRefs.current[step.line], () => diamondRef.current, 'ifelse');
        stTimeout(() => {
          setActiveCondition((c) => (c ? { ...c, result: step.result, resolved: true } : c));
          stTimeout(() => {
            setActiveCondition(null);
            {
              const nextAtomic = allSteps[cursor + 1];
              const completedEntry = !nextAtomic || nextAtomic.entryIndex !== step.entryIndex;
              const checkpoint = completedEntry
                ? { entryIndex: step.entryIndex + 1, snapshot: step.after }
                : refreshBoundaryForStep(cursor);
              persistRefreshState(checkpoint.entryIndex, checkpoint.snapshot);
            }
            commitStepCursor((c) => c + 1);
            stepBusyRef.current = false;
          }, COND_HOLD_MS);
        }, (step.blockType === 'elif' || step.blockType === 'match') ? COND_ELIF_EVAL_MS : COND_EVAL_MS); // elif/match: connector arrival ke baad hi flash
      }
    } else if (step.kind === 'print') {
      setConsoleLines(step.after.consoleLines); consoleLinesRef.current = step.after.consoleLines;
      showTerminalForOutput(step.after.consoleLines);
      syncTerminalSizeThenDraw(step.after.consoleLines, () => {
        queuePrintConnector(() => anchorRefs.current[step.line], () => resolveTerminalPrintTarget(step.after.consoleLines.length - 1), null, step.line, codeRevision);
      });
      stTimeout(() => {
        const nextAtomic = allSteps[cursor + 1];
        const completedEntry = !nextAtomic || nextAtomic.entryIndex !== step.entryIndex;
        const checkpoint = completedEntry
          ? { entryIndex: step.entryIndex + 1, snapshot: step.after }
          : refreshBoundaryForStep(cursor);
        persistRefreshState(checkpoint.entryIndex, checkpoint.snapshot);
        commitStepCursor((c) => c + 1); stepBusyRef.current = false;
      }, DRAW_MS + FADE_MS + 250 + 0 /* terminal ab manual-resize hai, auto-resize wait ki zaroorat nahi */);
    } else if (step.kind === 'funcdef' || step.kind === 'return' || step.kind === 'call_stmt') {
      // funcdef/return/call_stmt — condition/loop headers jaisa hi, koi variable badalta nahi,
      // sirf line ko active dikha ke thodi der ruko phir aage badho. Pehle yeh koi branch match
      // nahi karte the isliye neeche wale 'op' default branch mein gir jaate the, jahan
      // step.left/step.right hi undefined hote hain — usse Step Forward/Back turant crash ho
      // jaata tha aur stepBusyRef kabhi reset na hone se saare 4 buttons permanently disabled
      // dikhte the jaise hi code mein koi function involve hota.
      stTimeout(() => {
        // return pe callee ke locals hatne chahiye — in steps ka `after` baaki sab kuch pehle jaisa hi hai, sirf drop alag
        setRevealedVars(step.after.revealedVars); setVarOrder(step.after.varOrder);
        knownVarsRef.current = new Set(step.after.varOrder);
        const nextAtomic = allSteps[cursor + 1];
        const completedEntry = !nextAtomic || nextAtomic.entryIndex !== step.entryIndex;
        const checkpoint = completedEntry
          ? { entryIndex: step.entryIndex + 1, snapshot: step.after }
          : refreshBoundaryForStep(cursor);
        persistRefreshState(checkpoint.entryIndex, checkpoint.snapshot);
        commitStepCursor((c) => c + 1); stepBusyRef.current = false;
      }, COND_HOLD_MS);
    } else {
      // op — declare/operation jaisa hi core-circle flow, bas ek atomic step ke roop mein
      const isNewVar = step.isFinal && !step.callAssign && !before.varOrder.includes(step.name);
      const cps = stepOpCopies(step, before);
      setActiveOp({
        opA: step.left.kind === 'var' ? step.left.name : null, operator: step.operator,
        opB: step.right.kind === 'var' ? step.right.name : null, resultName: step.isFinal ? step.name : null,
        litA: numLit(step.left), litB: numLit(step.right),
        copyA: cps.copyA, copyB: cps.copyB,
      });
      stTimeout(() => {
        const core = coreRef.current;
        const refA = refFor(step.left, 'A', cps);
        if (core && refA) spawnDrawConnector(refA, core, 'operation');
      }, 20);
      stTimeout(() => {
        // doosra operand OPERAND_GAP_MS baad (pehle A, phir B)
        const core = coreRef.current;
        const refB = refFor(step.right, 'B', cps);
        if (core && refB) spawnDrawConnector(refB, core, 'operation');
      }, 20 + OPERAND_GAP_MS);
      stTimeout(() => {
        const finishOp = (skipConnector) => {
          if (step.callAssign) applyPending(step.after.pendingVars || {});
          setRevealedVars(step.after.revealedVars);
          setVarOrder(step.after.varOrder);
          knownVarsRef.current = new Set(step.after.varOrder);
          setTempOrder(step.after.tempOrder);
          setTempValues(step.after.tempValues);
          stTimeout(() => {
            if (!skipConnector) {
              const core = coreRef.current;
              const destRef = step.isFinal ? boxRefs.current[step.name] : tempRefs.current[step.tempId];
              if (core && destRef) spawnDrawConnector(core, destRef, 'operation');
            }
            stTimeout(() => {
              setActiveOp(null);
              {
                const nextAtomic = allSteps[cursor + 1];
                const completedEntry = !nextAtomic || nextAtomic.entryIndex !== step.entryIndex;
                const checkpoint = completedEntry
                  ? { entryIndex: step.entryIndex + 1, snapshot: step.after }
                  : refreshBoundaryForStep(cursor);
                persistRefreshState(checkpoint.entryIndex, checkpoint.snapshot);
              }
              commitStepCursor((c) => c + 1);
              stepBusyRef.current = false;
            }, DRAW_MS + FADE_MS + 150);
          }, 40);
        };
        if (isNewVar) {
          setSpawningVar({ name: step.name, value: step.after.revealedVars[step.name] });
          // box abhi CENTER mein hai — result connector isi waqt uss tak, fly hone se PEHLE
          stTimeout(() => {
            const core = coreRef.current;
            if (core && spawnCellRef.current) spawnDrawConnector(core, spawnCellRef.current, 'operation');
          }, SPAWN_CONNECTOR_DELAY);
          stTimeout(() => { clearDeclareAnims(); setSpawningVar(null); finishOp(true); }, SPAWN_MS);
        } else {
          finishOp(false);
        }
      }, DRAW_MS + FADE_MS + 60 + OPERAND_GAP_MS);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stepCursor, allSteps, manualMode]);

  const stepBackward = useCallback(() => {
    if (stepBusyRef.current) return;
    manualStepGenRef.current += 1;
    // same sync as stepForward — abhi tak jitna auto-play animate kar chuka hai usi se cursor shuru karo
    const cursor = manualMode ? stepCursorRef.current : allSteps.filter((s) => s.entryIndex < animatedLogRef.current.length).length;
    if (cursor <= 0) return;
    if (!manualMode) {
      // Pause ke baad manual step lene par sirf top-level timer nahi, playEntry ke
      // internal timers bhi cancel hone chahiye. Warna Step Back ke baad purane
      // connector/box callbacks nayi state ke upar fire karte hain.
      clearAllPausableTimers();
      playGenRef.current += 1;
      pausableClearTimeout(playTimer.current);
      clearDeclareAnims(); clearPrintAnims();
      pendingPrintConnectorRef.current = null;
      pendingEphemeralConnectorRef.current = null;
      setManualMode(true); setIsPaused(false); setAnimating(false); commitStepCursor(cursor);
    }
    const step = allSteps[cursor - 1];
    const before = cursor - 2 >= 0 ? allSteps[cursor - 2].after : EMPTY_SNAP;
    stepBusyRef.current = true;
    markActiveLine(step.line);
    if (step.kind !== 'declare') applyPending(before.pendingVars || {});

    if (step.kind === 'loop') {
      // Reverse stepping used to have no loop branch because loop headers were absent
      // from allSteps. Show the loop header for one complete pulse while rewinding,
      // then move the cursor to the previous timeline position.
      const loopState = {
        blockType: step.blockType, iteration: step.iteration,
        loopVar: step.loopVar, loopVarValue: step.loopVarValue,
        condition: step.condition, conditionResult: step.conditionResult,
        exit: step.exit, pulseKey: ++loopPulseCounterRef.current, pulseActive: true,
      };
      activeLoopRef.current = loopState;
      setActiveLoop(loopState);
      drawEphemeralConnectorWhenReady(() => loopNodeRef.current, () => anchorRefs.current[step.line], step.blockType === 'for' ? 'for' : 'while');
      stTimeout(() => {
        if (activeLoopRef.current?.pulseKey === loopState.pulseKey) {
          activeLoopRef.current = null;
          setActiveLoop(null);
        }
        const checkpoint = refreshBoundaryForStep(cursor - 1);
        persistRefreshState(checkpoint.entryIndex, checkpoint.snapshot);
        commitStepCursor((c) => c - 1); stepBusyRef.current = false;
      }, LOOP_PULSE_MS + (step.exit ? LOOP_EXIT_MS : 120));
    } else if (step.kind === 'declare') {
      const anchor = anchorRefs.current[step.line];
      const box = boxRefs.current[step.name];
      if (box && anchor) spawnDrawConnector(box, anchor, 'declare');
      stTimeout(() => {
        applyPending(before.pendingVars || {});
        setRevealedVars(before.revealedVars); setVarOrder(before.varOrder);
        knownVarsRef.current = new Set(before.varOrder);
        {
          const checkpoint = refreshBoundaryForStep(cursor - 1);
          persistRefreshState(checkpoint.entryIndex, checkpoint.snapshot);
        }
          commitStepCursor((c) => c - 1); stepBusyRef.current = false;
      }, DRAW_MS + FADE_MS + 150);
    } else if (step.kind === 'condition') {
      // condition ne koi variable change nahi kiya tha, isliye backward mein sirf uska diamond
      // dobara (already-resolved state mein) briefly dikhao — visual continuity ke liye — phir cursor wapas
      setActiveCondition({ blockType: step.blockType, text: step.text, subjectLabel: step.subjectLabel, result: step.result, resolved: true, cases: step.cases, matchedLine: step.matchedLine });
      drawEphemeralConnectorWhenReady(() => diamondRef.current, () => anchorRefs.current[step.line], 'ifelse');
      const holdMs = step.blockType === 'else' ? COND_ELSE_MS : COND_HOLD_MS;
      stTimeout(() => {
        setActiveCondition(null);
        {
        const checkpoint = refreshBoundaryForStep(cursor - 1);
        persistRefreshState(checkpoint.entryIndex, checkpoint.snapshot);
      }
        commitStepCursor((c) => c - 1);
        stepBusyRef.current = false;
      }, holdMs);
    } else if (step.kind === 'print') {
      // undo hone se pehle terminal abhi bhi FULL (is line samet) content dikha raha hai — usi size pe settle
      // karke, wahin se line ke source tak connector reverse-fly karo
      const undoRowIdx = consoleLinesRef.current.length - 1; // jo output line abhi undo hone waali hai
      syncTerminalSizeThenDraw(consoleLinesRef.current, () => {
        drawPrintConnectorWhenReady(() => resolveTerminalPrintTarget(undoRowIdx), () => anchorRefs.current[step.line]);
      });
      stTimeout(() => {
        setConsoleLines(before.consoleLines); consoleLinesRef.current = before.consoleLines;
        const checkpoint = refreshBoundaryForStep(cursor - 1);
        persistRefreshState(checkpoint.entryIndex, checkpoint.snapshot);
        commitStepCursor((c) => c - 1); stepBusyRef.current = false;
      }, DRAW_MS + FADE_MS + 250 + 0);
    } else if (step.kind === 'funcdef' || step.kind === 'return' || step.kind === 'call_stmt') {
      // forward wale funcdef/return/call_stmt branch ka hi reverse — koi variable restore
      // nahi karna (in steps ne kabhi koi variable badla hi nahi tha), bas cursor wapas
      stTimeout(() => {
        // return undo hone par callee ke locals wapas aane chahiye (before = is step se pehle ki state)
        setRevealedVars(before.revealedVars); setVarOrder(before.varOrder);
        knownVarsRef.current = new Set(before.varOrder);
        const checkpoint = refreshBoundaryForStep(cursor - 1);
        persistRefreshState(checkpoint.entryIndex, checkpoint.snapshot);
        commitStepCursor((c) => c - 1); stepBusyRef.current = false;
      }, COND_HOLD_MS);
    } else {
      // op — reverse: result -> core, phir (pehle consumed temp(s) wapas la ke) core -> operand(s), phir purani state settle
      const cps = stepOpCopies(step, before);
      setActiveOp({
        opA: step.left.kind === 'var' ? step.left.name : null, operator: step.operator,
        opB: step.right.kind === 'var' ? step.right.name : null, resultName: step.isFinal ? step.name : null,
        litA: numLit(step.left), litB: numLit(step.right),
        copyA: cps.copyA, copyB: cps.copyB,
      });
      const resultRef = step.isFinal ? boxRefs.current[step.name] : tempRefs.current[step.tempId];
      stTimeout(() => {
        const core = coreRef.current;
        if (core && resultRef) spawnDrawConnector(resultRef, core, 'operation');
      }, 20);
      stTimeout(() => {
        // is step ne jo operand temp(s) consume kiye the, unhe pehle wapas render karo — tabhi unse connector ja sakega
        [step.left, step.right].forEach((src) => {
          if (src.kind === 'temp' && before.tempOrder.includes(src.tempId)) {
            setTempValues((v) => ({ ...v, [src.tempId]: before.tempValues[src.tempId] }));
            setTempOrder((ord) => (ord.includes(src.tempId) ? ord : [...ord, src.tempId]));
          }
        });
        stTimeout(() => {
          const core = coreRef.current;
          // forward ka ulta: pehle B tak, OPERAND_GAP_MS baad A tak
          const refB = refFor(step.right, 'B', cps);
          if (core && refB) spawnDrawConnector(core, refB, 'operation');
          stTimeout(() => {
            const c2 = coreRef.current;
            const rA = refFor(step.left, 'A', cps);
            if (c2 && rA) spawnDrawConnector(c2, rA, 'operation');
          }, OPERAND_GAP_MS);
          stTimeout(() => {
            setRevealedVars(before.revealedVars); setVarOrder(before.varOrder);
            setTempOrder(before.tempOrder); setTempValues(before.tempValues);
            knownVarsRef.current = new Set(before.varOrder);
            setActiveOp(null);
            const checkpoint = refreshBoundaryForStep(cursor - 1);
            persistRefreshState(checkpoint.entryIndex, checkpoint.snapshot);
            commitStepCursor((c) => c - 1); stepBusyRef.current = false;
          }, DRAW_MS + FADE_MS + 150 + OPERAND_GAP_MS);
        }, 40);
      }, DRAW_MS + FADE_MS + 60);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [stepCursor, allSteps, manualMode]);

  /* ---------- Play button ko manual-step ke baad "resume" karne dena ----------
     Pehle: ek baar Step Back/Forward dabate hi manualMode true ho jaata tha aur Play/Pause
     button poori tarah disabled ho jaata tha — jab tak user "Visualise" se shuru se restart
     na kare. Ab: jab tak animation sach mein COMPLETE nahi hui (last step tak nahi pahunchi),
     Play button se yahin-se-aage auto-play resume ho sakta hai — chahe beech mein kitni baar
     bhi step back/forward kiya ho. */
  const resumeFromStep = useCallback(() => {
    if (stepBusyRef.current || !playEntryRef.current) return;
    manualStepGenRef.current += 1;
    holdAfterRefreshRef.current = null; // refresh-hold: Play dabane se resume allowed
    clearFrozenConnectors(); // refresh ke baad restore hui frozen lines hatao — entry replay naya connector banayegi
    const cursor = manualMode ? stepCursorRef.current : allSteps.filter((s) => s.entryIndex < animatedLogRef.current.length).length;
    if (!allSteps.length || cursor >= allSteps.length) return; // pehle se hi complete hai, resume karne ko kuch nahi
    const resumeEntryIndex = allSteps[cursor].entryIndex;
    const firstStepOfResumeEntry = allSteps.findIndex((s) => s.entryIndex === resumeEntryIndex);
    const resumeSnap = firstStepOfResumeEntry > 0
      ? allSteps[firstStepOfResumeEntry - 1].after
      : EMPTY_SNAP;

    // Manual stepping is a visual preview. Before returning to the normal playback pipeline,
    // restore the persistent snapshot immediately BEFORE the execution entry we are about to replay.
    // A compound entry can contain multiple atomic allSteps, so restoring allSteps[cursor - 1]
    // could restore an intermediate temp state and break the replay.
    
    clearDeclareAnims();
    clearPrintAnims();
    // Step Back rewinds the visual timeline. Any print-event keys recorded before the rewind
    // belong to the old playback pass; when Play replays those print entries, they MUST be
    // allowed to create their connector again. Otherwise queuePrintConnector() sees the same
    // auto:<index>:<line>:<output> key and silently skips the connector.
    drawnPrintEventKeysRef.current.clear();
    drawnCallEventKeysRef.current.clear();
    pendingPrintConnectorRef.current = null;
    pendingEphemeralConnectorRef.current = null;
    connectorRequestGenRef.current = {};
    ephemeralConnectorVersionRef.current += 1;
    setSpawningVar(null);
    setActiveOp(null);
    setActiveCondition(null);
    setActiveLoop(null);
    activeLoopRef.current = null;
    resetCallFrame();
    // Refresh ke baad Play: entry-boundary ka function window / call stack / loop / condition wapas lagao,
    // phir wahi entry dobara replay hogi (duplicate frame nahi banega).
    { const bv = boundaryViewRef.current; boundaryViewRef.current = null; if (bv) applyViewState(bv); }
    applyPending(resumeSnap.pendingVars || {});
    setRevealedVars(resumeSnap.revealedVars);
    setVarOrder(resumeSnap.varOrder);
    setTempOrder(resumeSnap.tempOrder);
    setTempValues(resumeSnap.tempValues);
    setConsoleLines(resumeSnap.consoleLines);
    consoleLinesRef.current = resumeSnap.consoleLines;
    knownVarsRef.current = new Set(resumeSnap.varOrder);

    clearAllPausableTimers();
    pausableClearTimeout(playTimer.current);
    playGenRef.current += 1;
    const myGen = playGenRef.current;
    const schedule = (fn, delay) => pausableSetTimeout(() => { if (playGenRef.current === myGen) fn(); }, delay);
    animQueueRef.current = validLog.slice(resumeEntryIndex);
    animatedLogRef.current = validLog.slice(0, resumeEntryIndex);
    queuedLenRef.current = validLog.length;
    animRunningRef.current = true;
    setManualMode(false);
    setIsPaused(false);
    setAnimating(true);
    const step = () => {
      if (isPausedRef.current) { playTimer.current = schedule(step, 150); return; }
      const entry = animQueueRef.current.shift();
      if (!entry) {
        animRunningRef.current = false;
        persistRefreshState(validLog.length, validLog.length ? allSteps[allSteps.length - 1].after : EMPTY_SNAP);
        // End resumed playback cleanly: no manual preview nodes or temporary boxes survive.
        clearDeclareAnims();
        clearPrintAnims();
        pendingPrintConnectorRef.current = null;
        pendingEphemeralConnectorRef.current = null;
        setSpawningVar(null);
        setActiveOp(null);
        setActiveCondition(null);
        setActiveLoop(null);
        activeLoopRef.current = null;
        setTempOrder([]);
        setTempValues({});
        setAnimating(false);
        return;
      }
      animatedLogRef.current = [...animatedLogRef.current, entry];
      const entryParsed = parseLine(entryLineText(linesRef.current, entry));
      const isIncompletePrintPlaceholder = entryParsed.type === 'print' && entry.output == null;
      const isFunctionEntry = entry.call_event === 'call' || entry.call_event === 'call+return';
      const isCallSiteBookkeeping = entryParsed.type === 'call_stmt';
      if (!isIncompletePrintPlaceholder && !isFunctionEntry && !isCallSiteBookkeeping) markActiveLine(entry.line);
      const holdMs = playEntryRef.current(entry);
      const entryIndex = validLog.indexOf(entry);
      playTimer.current = schedule(() => {
        const nextEntryIndex = entryIndex + 1;
        const lastStepOfEntry = [...allSteps].reverse().find((st) => st.entryIndex === entryIndex);
        persistRefreshState(nextEntryIndex, lastStepOfEntry?.after || EMPTY_SNAP);
        step();
      }, holdMs);
    };
    playTimer.current = schedule(step, 120);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [manualMode, stepCursor, allSteps, validLog]);

  // "Sample Source Code" ab do-level menu hai — top level pe sirf 4 groups dikhte hain
  // (Arithmetic Operations / Conditional Statements / Loops / Full Feature Demo), group
  // click karne pe uske andar ke individual snippets. Full Feature Demo akela hai isliye
  // usko submenu nahi chahiye — group click karte hi seedha wahi snippet select ho jaata hai.
  const sampleGroups = [
    {
      label: 'Arithmetic Operations',
      items: [
        ['Addition', 'a = 10\nb = 5\nc = a + b'],
        ['Subtraction', 'a = 10\nb = 5\nc = a - b'],
        ['Multiplication', 'a = 5\nb = 3\nc = a * b'],
        ['Division', 'a = 20\nb = 4\nc = a / b'],
        ['Modulo', 'a = 17\nb = 5\nc = a % b'],
        ['Print', 'x = 10\nprint(x)'],
      ],
    },
    {
      label: 'Conditional Statements',
      items: [
        ['If Only', 'a = 10\nif a > 5:\n    b = 1\nprint(b)'],
        ['If-Else', 'a = 3\nif a > 5:\n    b = 1\nelse:\n    b = 2\nprint(b)'],
        ['If-Elif-Else', 'a = 3\nif a > 5:\n    b = 1\nelif a > 0:\n    b = 2\nelse:\n    b = 3\nprint(b)'],
        ['Switch Case', 'x = 2\nmatch x:\n    case 1:\n        print("One")\n    case 2:\n        print("Two")\n    case 3:\n        print("Three")'],
        ['Switch Case + Default', 'day = 7\nmatch day:\n    case 1:\n        print("Monday")\n    case 6:\n        print("Saturday")\n    case _:\n        print("Some other day")'],
        ['Switch Inside For Loop', 'for i in range(3):\n    match i:\n        case 0:\n            print("zero")\n        case 1:\n            print("one")\n        case _:\n            print("many")'],
      ],
    },
    {
      label: 'Loops',
      items: [
        ['For Loop', 'total = 0\nfor i in range(5):\n    total = total + i\nprint(total)'],
        ['While Loop', 'n = 5\nresult = 1\nwhile n > 0:\n    result = result * n\n    n = n - 1\nprint(result)'],
        ['If Inside For Loop', 'evens = 0\nfor i in range(6):\n    if i % 2 == 0:\n        evens = evens + 1\nprint(evens)'],
        ['Focus Hold Test', 'for i in range(3):\n    if i < 2:\n        a = i + 1\n        b = a * 2\n        if b > 2:\n            c = b + 10\n            d = c * 2\n            e = d - 1\n        else:\n            c = b + 5\n            d = c * 2\n    else:\n        a = i + 10\n        b = a * 2\n    total = i + 100\nprint(total)'],
      ],
    },
    {
      label: 'Functions',
      items: [
        ['Definition + Call', 'def greet():\n    print("Hello")\ngreet()'],
        ['Parameters + Arguments', 'def add(a, b):\n    print(a + b)\nadd(3, 4)'],
        ['Return Value', 'def square(x):\n    return x * x\nresult = square(5)\nprint(result)'],
        ['Nested Function Calls', 'def double(x):\n    return x * 2\ndef add_one(x):\n    return x + 1\nresult = double(add_one(3))\nprint(result)'],
        ['Recursion', 'def factorial(n):\n    if n <= 1:\n        return 1\n    return n * factorial(n - 1)\nprint(factorial(5))'],
        ['Local/Global Scope', 'count = 0\ndef increment():\n    global count\n    count = count + 1\nincrement()\nincrement()\nprint(count)'],
        ['Errors Inside Functions', 'def divide(a, b):\n    return a / b\nprint(divide(10, 0))'],
        ['Default Arguments', 'def greet(name="World"):\n    print("Hello " + name)\ngreet()\ngreet("Claude")'],
        ['*args', 'def total(*args):\n    result = 0\n    for n in args:\n        result = result + n\n    return result\nprint(total(1, 2, 3, 4))'],
        ['**kwargs', 'def describe(**kwargs):\n    for key in kwargs:\n        print(key)\n        print(kwargs[key])\ndescribe(name="Ada", age=36)'],
        ['Multiple Return Paths', 'def classify(n):\n    if n < 0:\n        return "negative"\n    elif n == 0:\n        return "zero"\n    else:\n        return "positive"\nprint(classify(-5))\nprint(classify(0))\nprint(classify(7))'],
      ],
    },
    {
      label: 'Full Feature Demo',
      snippet:
        'a = 10\n' +
        'b = 5\n' +
        'c = a + b\n' +
        'd = (a + b) * (c - 2)\n' +
        'print(c)\n' +
        'print("This line is deliberately long so the terminal auto-expands to fit it")\n' +
        'print(a)\n' +
        'if a > b:\n' +
        '    print("a is bigger")\n' +
        'elif a == b:\n' +
        '    print("a and b are equal")\n' +
        'else:\n' +
        '    print("b is bigger")\n' +
        'total = 0\n' +
        'for i in range(5):\n' +
        '    total = total + i\n' +
        'print(total)\n' +
        'n = 5\n' +
        'while n > 0:\n' +
        '    n = n - 1\n' +
        'print(n)\n' +
        'print(never_declared)\n' +
        'this is not valid python at all',
    },
    {
      label: 'Function Feature Demo',
      snippet:
        'def square(x):\n' +
        '    return x * x\n' +
        '\n' +
        'def sum_all(*args):\n' +
        '    total = 0\n' +
        '    for n in args:\n' +
        '        total = total + n\n' +
        '    return total\n' +
        '\n' +
        'def describe(name, age=0, **extra):\n' +
        '    print(name)\n' +
        '    print(age)\n' +
        '    for key in extra:\n' +
        '        print(extra[key])\n' +
        '\n' +
        'def factorial(n):\n' +
        '    if n <= 1:\n' +
        '        return 1\n' +
        '    return n * factorial(n - 1)\n' +
        '\n' +
        'counter = 0\n' +
        '\n' +
        'def bump():\n' +
        '    global counter\n' +
        '    counter = counter + 1\n' +
        '    return counter\n' +
        '\n' +
        'print(square(4))\n' +
        'print(sum_all(1, 2, 3, 4))\n' +
        'describe("Ada", 36, city="London")\n' +
        'print(factorial(5))\n' +
        'print(bump())\n' +
        'print(bump())\n' +
        'print(square(square(2)))\n' +
        'print(counter)\n' +
        'print(undefined_var)',
    },
  ];

  // "Notes" panel — samples panel jaisa hi popup. notesSeenId = user ne jo sabse naya note dekha tha (localStorage mein);
  // USER_NOTES[0] ka id usse alag ho toh button pe naya-note dot dikhta hai.
  const [notesOpen, setNotesOpen] = useState(false);
  const notesBtnRef = useRef(null);
  const notesPanelRef = useRef(null);
  const [notesSeenId, setNotesSeenId] = useState(() => {
    try { return localStorage.getItem(NOTES_SEEN_KEY) || ''; } catch { return ''; }
  });
  const hasUnreadNotes = USER_NOTES.length > 0 && USER_NOTES[0].id !== notesSeenId;
  const markNotesSeen = () => {
    const id = USER_NOTES[0]?.id || '';
    setNotesSeenId(id);
    try { localStorage.setItem(NOTES_SEEN_KEY, id); } catch { /* storage unavailable — dot bas session tak hi hatega */ }
  };
  useEffect(() => {
    if (!notesOpen) return;
    const onDocMouseDown = (e) => {
      if (notesPanelRef.current && notesPanelRef.current.contains(e.target)) return;
      if (notesBtnRef.current && notesBtnRef.current.contains(e.target)) return; // toggle button apna open/close khud sambhalta hai
      setNotesOpen(false);
    };
    document.addEventListener('mousedown', onDocMouseDown);
    return () => document.removeEventListener('mousedown', onDocMouseDown);
  }, [notesOpen]);

  const [samplesOpen, setSamplesOpen] = useState(false); // "Sample Source Code" panel canvas ke top-right mein
  const [activeSampleGroup, setActiveSampleGroup] = useState(null); // null = top-level 4 groups dikh rahe hain; kisi group ka label = uske andar ke items dikh rahe hain
  const samplesBtnRef = useRef(null);   // toolbar wala toggle button — isko "outside click" mein nahi ginna
  const samplesPanelRef = useRef(null); // khud panel — iske andar ke click bhi "outside" nahi hain

  // Settings dropdown. closeErrorPopupOnEditorClick: ON = editor ke andar kahin bhi click karne par
  // error popup band ho jaata hai. OFF (default) = purana behaviour, popup sirf uske symbol ko
  // dubara click karne par band hota hai.
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [closeErrorPopupOnEditorClick, setCloseErrorPopupOnEditorClick] = useState(false);
  // allowSwitchDuringRun: ON = program chal raha ho tab bhi Call Stack mein doosre function pe click
  // karke displayed function window switch ho jaati hai (execution background mein normal chalta rehta
  // hai, sirf displayed window badalti hai). OFF (default) = chalte waqt doosre function pe click se
  // window switch nahi hoti; poora run khatam hone ke baad hi snapshot inspect kar sakte ho.
  // (Active/displayed function pe click se close/reopen toggle dono modes mein kaam karta hai.)
  const [allowSwitchDuringRun, setAllowSwitchDuringRun] = useState(false);
  const settingsBtnRef = useRef(null);
  const settingsPanelRef = useRef(null);
  useEffect(() => {
    if (!settingsOpen) return;
    const onDocMouseDown = (e) => {
      if (settingsPanelRef.current && settingsPanelRef.current.contains(e.target)) return;
      if (settingsBtnRef.current && settingsBtnRef.current.contains(e.target)) return;
      setSettingsOpen(false);
    };
    document.addEventListener('mousedown', onDocMouseDown);
    return () => document.removeEventListener('mousedown', onDocMouseDown);
  }, [settingsOpen]);

  // panel band hote hi submenu bhi reset — agli baar khulne pe wapas top-level 4 groups se shuru ho
  useEffect(() => {
    if (!samplesOpen) setActiveSampleGroup(null);
  }, [samplesOpen]);

  // ── Click-outside-to-close (baaki dropdown menus jaisa) ─────────────────
  // mousedown (click nahi) isliye use kiya hai taaki agar user panel ke andar text select
  // karke bahar drag khatam kare, ya kisi button pe mousedown+drag ho, toh galti se band na ho —
  // yeh sirf standard "naye click ki shuruaat panel ke bahar hui" wala case pakadta hai.
  useEffect(() => {
    if (!samplesOpen) return;
    const onDocMouseDown = (e) => {
      if (samplesPanelRef.current && samplesPanelRef.current.contains(e.target)) return;
      if (samplesBtnRef.current && samplesBtnRef.current.contains(e.target)) return; // toggle button apna khud ka open/close sambhalta hai
      setSamplesOpen(false);
    };
    document.addEventListener('mousedown', onDocMouseDown);
    return () => document.removeEventListener('mousedown', onDocMouseDown);
  }, [samplesOpen]);

  // ── Per-panel ctrl+scroll zoom ──────────────────────────────────────────
  // Editor pane aur animation (viz) pane apna-apna independent zoom level rakhte
  // hain. Cursor jis panel ke andar ho, sirf usi panel ka content zoom hota hai —
  // browser ka page-zoom sirf tabhi trigger hota hai jab cursor in dono panels ke
  // bahar ho (jaise file-tree/sidebar ya activity bar ke paas), kyunki wahan ctrl+
  // wheel handler attach hi nahi hai to preventDefault kabhi call nahi hota.
  const ZOOM_MIN = 0.5;
  const ZOOM_MAX = 2.5;
  const [editorZoom, setEditorZoom] = useState(1);
  const [vizZoom, setVizZoom] = useState(1);
  const clampZoom = (z) => Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, z));

  // React ka onWheel prop root pe PASSIVE listener ke roop mein attach hota hai, isliye us
  // synthetic handler ke andar e.preventDefault() call karna silently fail ho jaata hai —
  // browser ka apna scroll/page-zoom bhi saath-saath chalta rehta hai (yahi "ajeeb sa"
  // behavior ki wajah thi). Fix: dono panels pe khud ka NATIVE wheel listener, explicitly
  // { passive: false } ke saath, taaki preventDefault() waaqai kaam kare — aur woh
  // preventDefault sirf tabhi lagta hai jab cursor us specific panel ke andar ho (kyunki
  // listener hi sirf usi panel ke DOM node pe hai). Panel ke bahar (sidebar, activity bar,
  // titlebar, terminal, etc.) koi listener hi nahi hai, isliye wahan page ka normal
  // behavior (ya browser page-zoom) bilkul untouched rehta hai.
  useEffect(() => {
    const el = codePaneRef.current;
    if (!el) return;
    const onWheel = (e) => {
      if (!e.ctrlKey) return; // ctrl nahi dabaya toh normal scroll hi rehne do
      e.preventDefault();
      e.stopPropagation();
      setEditorZoom((z) => clampZoom(z - e.deltaY * 0.0015));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);
  useEffect(() => {
    const el = vizPaneRef.current;
    if (!el) return;
    const onWheel = (e) => {
      if (!e.ctrlKey) return;
      e.preventDefault();
      e.stopPropagation();
      setVizZoom((z) => clampZoom(z - e.deltaY * 0.0015));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, []);

  // ── Right-click-hold-drag pan (Unity / Blender style) ───────────────────
  // Zoom ki tarah, editor aur viz pane ka apna-apna independent pan offset hai.
  // Right mouse button dabaye rakh ke drag karo toh zoomed content vaha-vaha
  // (translate) hota hai — left click free rehta hai (editor mein caret place
  // karne ke liye, viz mein future clicks ke liye). Native window listeners
  // isliye use kiye hain taaki drag panel ke bahar mouse chala jaaye tab bhi
  // move/up events miss na ho (jaisa OS-level tools mein hota hai).
  const [editorPan, setEditorPan] = useState({ x: 0, y: 0 });
  const [vizPan, setVizPan] = useState({ x: 0, y: 0 });
  // hazard popup fixed-position hai (click ke waqt ki icon-position pe) — code type karne, pan ya zoom
  // se line khisak jaati hai, isliye in sab pe popup band kar dete hain taaki kabhi galat jagah na dikhe
  useEffect(() => { setHazardPopup(null); }, [code, editorPan.x, editorPan.y, editorZoom]);
  const [panningPane, setPanningPane] = useState(null); // 'editor' | 'viz' | null — sirf cursor feedback ke liye
  const panDragRef = useRef(null); // { pane, startX, startY, baseX, baseY }

  // Editor ka pan "endless" nahi hai jaise viz canvas — ek asli reference frame hai: zoom
  // jitna zyada, utna hi zyada content pane ke bahar overflow hota hai, aur pan sirf usi
  // overflow ke barabar tak allowed hai. Zoom 1x pe overflow hi nahi hai, isliye pan bhi 0
  // pe clamp ho jaata hai — "maine kuch pick kiya aur woh screen pe hamesha ke liye chal
  // raha hai" wala feel yahi khatam karta hai. (Viz canvas jaan-boojh kar iske bina hai —
  // woh ek endless grid hai, usmein bounds ka koi matlab nahi.)
  const clampEditorPan = useCallback((pan, zoom) => {
    const rect = codePaneRef.current?.getBoundingClientRect();
    if (!rect) return pan;
    const maxX = (rect.width * Math.max(zoom - 1, 0)) / 2;
    const maxY = (rect.height * Math.max(zoom - 1, 0)) / 2;
    return { x: Math.min(maxX, Math.max(-maxX, pan.x)), y: Math.min(maxY, Math.max(-maxY, pan.y)) };
  }, []);
  // zoom badlega/ghategga toh bounds bhi badalte hain — purana pan naye bounds ke hisaab se turant re-clamp
  useEffect(() => {
    setEditorPan((p) => clampEditorPan(p, editorZoom));
  }, [editorZoom, clampEditorPan]);

  const handlePanMove = useCallback((e) => {
    const d = panDragRef.current;
    if (!d) return;
    const next = { x: d.baseX + (e.clientX - d.startX), y: d.baseY + (e.clientY - d.startY) };
    if (d.pane === 'editor') setEditorPan(clampEditorPan(next, editorZoom)); else setVizPan(next);
  }, [clampEditorPan, editorZoom]);
  const handlePanEnd = useCallback(() => {
    panDragRef.current = null;
    setPanningPane(null);
    window.removeEventListener('mousemove', handlePanMove);
    window.removeEventListener('mouseup', handlePanEnd);
  }, [handlePanMove]);
  const beginPan = useCallback((e, pane) => {
    if (e.button !== 2) return; // sirf right mouse button se pan shuru hota hai
    e.preventDefault();
    const base = pane === 'editor' ? editorPan : vizPan;
    panDragRef.current = { pane, startX: e.clientX, startY: e.clientY, baseX: base.x, baseY: base.y };
    setPanningPane(pane);
    window.addEventListener('mousemove', handlePanMove);
    window.addEventListener('mouseup', handlePanEnd);
  }, [editorPan, vizPan, handlePanMove, handlePanEnd]);

  // "Reset size" — sirf us panel ka zoom + pan (position) default pe wapas; code, animation ya
  // baaki state ko chhuta nahi
  const resetPaneView = useCallback((pane) => {
    if (pane === 'editor') { setEditorZoom(1); setEditorPan({ x: 0, y: 0 }); }
    else { setVizZoom(1); setVizPan({ x: 0, y: 0 }); }
    if (panDragRef.current && panDragRef.current.pane === pane) { panDragRef.current = null; setPanningPane(null); }
  }, []);
  const editorViewIsDefault = editorZoom === 1 && editorPan.x === 0 && editorPan.y === 0;
  const vizViewIsDefault = vizZoom === 1 && vizPan.x === 0 && vizPan.y === 0;

  // sample button click — naya snippet ho ya wahi purana dobara click ho, dono cases mein
  // animation shuru se chalni chahiye (manual step-mode se bahar nikal ke)
  const handleSampleClick = useCallback((snippet) => {
    setSamplesOpen(false); // panel khula reh jaata tha poore playback ke dauraan — baad mein
    // terminal jab print() pe khulta hai toh usi khule panel ke upar overlap ho jaata tha
    setManualMode(false);
    commitStepCursor(0);
    // FIX 1 (for loop kabhi kaam nahi karta tha): sample poora ready code hota hai, paste jaisa — user ne koi
    // "dedent" nahi kiya. Sample ka for/while loop aksar file ke END tak jaata hai (uske baad koi dedent line nahi),
    // isliye loopBodyReady() ko scopeClosed kabhi true nahi milta tha aur loop animate hi nahi hota tha — sirf tab
    // chalta tha jab pehle se koi paste ho chuka ho (pasteReleaseRef true reh gaya ho). Ab sample click par hamesha release.
    pasteReleaseRef.current = true;
    // FIX 2 (sample switch par apne aap run nahi hota tha): Visualise button jaisa poora fresh start —
    // pehle sirf manualMode/cursor reset hota tha. Agar run PAUSED tha toh naye sample ka drain-loop paused hi rehta
    // tha, aur purana loop/condition/pin canvas pe atka reh jaata tha.
    refreshRestoredRef.current = false;
    isPausedRef.current = false; setIsPaused(false);
    setActiveLoop(null); activeLoopRef.current = null; setLoopPreview(null);
    activeConditionRef.current = null; setActiveCondition(null); setConditionPreview(null); setActiveOp(null);
    deferredLoopLinesRef.current.clear(); releasedLoopLinesRef.current.clear();
    releasePinnedAnimation();
    if (!realTimeVisualize) {
      // Real-time OFF: typing-effect fetch nahi karega, isliye sample (explicit action) khud visualize karwata hai.
      invalidateStaleRun();
      if (snippet !== code) setCode(snippet);
      handleVisualize({ movie: true, code: snippet });
      return;
    }
    if (snippet === code) {
      // code same hai toh setCode se koi re-render/fetch trigger nahi hoga —
      // seedha replayKey bump karke existing executionLog replay karwao
      setReplayKey((k) => k + 1);
    } else {
      // naya code — jab async fetch se naya executionLog aayega, samplePendingRef
      // use "movie" ki tarah replay karwayega (snap nahi)
      samplePendingRef.current = true;
      setCode(snippet);
    }
  }, [code, realTimeVisualize, handleVisualize]);

  /* ---------- Reset: screen pe jo bhi khula/atka reh gaya ho, sab poori tarah saaf karo ---------- */
  const performReset = useCallback(() => {
    // koi purani "Visualise" request abhi bhi chal rahi ho toh usse cancel kardo
    if (abortRef.current) abortRef.current.abort();

    // loop node reset pe jaldi (≈0.15s) fade ho — flag exit animation ke baad apne aap off ho jaata hai
    setLoopFastExit('instant'); // canvas pehle hi fade ho chuka hai — loop ka alag exit-flash na aaye
    setTimeout(() => setLoopFastExit(false), 800);

    // koi menu/popup khula reh gaya ho (Sample Source Code panel, ya kisi line ka hazard popup) — sab band
    setSamplesOpen(false);
    setNotesOpen(false);
    setHazardPopup(null);

    // fast typing ya cheezein jaldi-jaldi rub karne ke karan agar koi connector beech animation mein hi
    // atka reh gaya hai, use turant hata do — warna woh screen pe hi reh jaata hai
    declareAnims.current.clear();
    callAnims.current.clear();
    if (svgFixedRef.current) {
      while (svgFixedRef.current.firstChild) svgFixedRef.current.removeChild(svgFixedRef.current.firstChild);
    }

    // cursor ko bhi wapas shuru mein le aao
    setCursorLine(1); setCursorCol(0);

    // zoom aur pan (dono panels) bhi bilkul original state mein wapas — jaise VS Code mein
    // "Reset Zoom" karne pe font/canvas apni default size aur position pe snap ho jaata hai
    setEditorZoom(1); setVizZoom(1);
    setEditorPan({ x: 0, y: 0 }); setVizPan({ x: 0, y: 0 });
    // agar reset ke waqt koi right-click pan drag chal hi raha tha, use bhi turant rok do
    panDragRef.current = null;
    setPanningPane(null);
    window.removeEventListener('mousemove', handlePanMove);
    window.removeEventListener('mouseup', handlePanEnd);

    // baaki poora state (variables, operations, loop/condition, terminal, manual-mode, step-cursor, etc.)
    // 'code' khaali hone wale effect se already poori tarah reset ho jaata hai. Yeh flag us effect ko
    // batata hai ki yeh khaali-hona ek ASLI Reset hai (isliye terminal bhi force-hide ho), na ki user
    // ka khud editor se sab hata dena.
    explicitResetRef.current = true;
    editorClearPreserveRef.current = false; // Reset hamesha poora wipe karta hai (Editor Clear jaisa preserve nahi)
    // Record REMOVE nahi karte: code pehle se '' ho (Reset -> refresh -> Reset) toh [code] effect dobara chalta hi nahi,
    // aur record ke bina refresh par default sample (Addition) wapas aa jaata tha. Isliye explicit EMPTY record likhte hain.
    try {
      sessionStorage.setItem(REFRESH_STATE_KEY, JSON.stringify({
        code: '', executionLog: [], entryIndex: 0, snapshot: EMPTY_SNAP, paused: false, savedAt: Date.now(),
      }));
    } catch { /* ignore */ }

    // Race fix: woh 'code khaali hone wale' effect sirf executionLog/validLog/replayKey badalne par
    // re-run hota hai, code par nahi — isliye terminal ka force-hide effectively DO renders baad
    // hota hai (pehle code='' commit hota hai, phir alag effect executionLog ko [] karta hai, TAB
    // jaake yeh effect chalta hai). Agar us beech ke gap mein koi PURANI animation ka schedule()
    // callback (playGenRef/playTimer se track hota hai, jo sirf us baad wale re-run ke cleanup mein
    // invalidate hota hai) fire ho jaaye — jaise abhi-abhi type kiye gaye print() ka show/expand call —
    // toh woh terminal ko wapas visible kar deta hai, reset ke turant baad. Chhoti/kam-line wali
    // codes mein aksar kuch pending hi nahi hota isliye woh theek dikhta hai, lekin 2-4+ lines
    // (especially print ke saath) mein yeh gap kaafi hota hai. Fix: yahin turant, synchronously,
    // saari in-flight animation invalidate karo aur terminal force-hide karo — us deferred effect ka
    // wait mat karo.
    pausableClearTimeout(playTimer.current);
    playGenRef.current += 1;
    animQueueRef.current = []; animRunningRef.current = false; queuedLenRef.current = 0; deferredLoopLinesRef.current.clear(); releasedLoopLinesRef.current.clear();
    setTerminalVisible(false); terminalVisibleRef.current = false;
    setTerminalHeight(TERMINAL_DEFAULT_H); terminalHeightRef.current = TERMINAL_DEFAULT_H;
    setIsPaused(false); setAnimating(false);

    // Editor Clear ke baad code pehle se '' hota hai -> setCode('') no-op, 'code khaali' effect dobara nahi chalta.
    // Isliye Reset yahin seedha animation + terminal + call-records wipe kar de (effect ke wipe ke saath idempotent).
    clearAnimationPanel({ stopPlayback: false });
    setConsoleLines([]); consoleLinesRef.current = [];
    recordedCallsRef.current = []; setRecordedCalls([]); recordOrderRef.current = 0; setSelectedRecordedIdx(null);

    setCode('');
  }, [handlePanMove, handlePanEnd]);

  // Reset: abrupt nahi — pehle sab kuch (animation panel, connectors, editor text, terminal) ~0.15s mein fade,
  // phir poori wipe. Playback fade shuru hote hi freeze ho jaata hai taaki fade ke dauraan kuch naya spawn na ho.
  const handleReset = useCallback(() => {
    if (resetTimerRef.current) return; // fade already chal rahi hai
    if (abortRef.current) abortRef.current.abort();
    clearAllPausableTimers();
    pausableClearTimeout(playTimer.current);
    playGenRef.current += 1;
    animQueueRef.current = []; animRunningRef.current = false;
    setIsPaused(false); setAnimating(false);
    if (fadeTimerRef.current) { clearTimeout(fadeTimerRef.current); fadeTimerRef.current = null; }
    setFadeMode('fast');
    setResetFade(true);
    resetTimerRef.current = window.setTimeout(() => {
      performReset();
      setResetFade(false);
      setFadeMode('hold'); // wipe ke baad exit-anims settle hone tak canvas hidden; naya run aate hi cancelPanelFade() un-hide kar deta hai
      resetTimerRef.current = null;
      fadeTimerRef.current = window.setTimeout(() => { fadeTimerRef.current = null; setFadeMode(null); }, 500);
    }, 170);
  }, [performReset]);

  /* ---------- Independent Clear controls (Reset se alag — Reset poora wipe karta hai, ye teeno sirf apna section) ---------- */
  // Har drain-loop (Visualise/sample replay + live typing) ka run-end yahin se guzarta hai.
  //  ON  = animation panel EXACTLY jaisa last state mein tha waisa rehta hai (loop card / exit state tak, kuch bhi hataya nahi).
  //  OFF = run khatam hote hi animation panel poora clear (terminal + editor untouched).
  // Loop card ka lifetime: loop ke andar (header + body, uske andar bulaye gaye callee bhi) card zinda rehta hai; jaise hi
  // execution us loop se BAHAR nikal jaata hai (same frame mein loop-scope ke bahar ki line, ya function return hokar
  // upar ke frame mein) aur program abhi khatam nahi hua, card ko hata do — warna woh bekaar screen pe atka rehta hai.
  // Agar bahar nikalne ke baad bhi hum kisi ENCLOSING loop ke andar hain (nested loop), toh card us outer loop ka ban jaata hai.
  // Program ke ant tak (last entry ke baad) jo card bacha hai woh preserve-setting ke hisaab se handle hota hai (finishPlayback).
  // Return: ab jo card active hai (ya null).
  function reconcileLoopCardForEntry(entry) {
    const card = activeLoopRef.current;
    if (!card || card.loopLine == null || !entry) return card;
    const depth = entry.call_depth ?? 0;
    const cardDepth = card.callDepth ?? 0;
    if (depth > cardDepth) return card; // loop ke andar se bulaye gaye function ki body — loop abhi bhi chal raha hai
    const info = scopeInfoRef.current;
    const scopes = info.scopeOfLine[entry.line] || [];
    if (depth === cardDepth && (entry.line === card.loopLine || scopes.includes(`L${card.loopLine}`))) return card;
    // loop se bahar nikal gaye — pehle dekho koi enclosing loop (isi frame mein) abhi bhi active hai kya
    let enclosingLine = null;
    if (entry.iteration != null) {
      for (let i = scopes.length - 1; i >= 0; i--) {
        const meta = info.scopeMeta[scopes[i]];
        if (meta && meta.kind === 'loop') { enclosingLine = meta.line; break; }
      }
    }
    let nextCard = null;
    if (enclosingLine != null) {
      const hdr = parseLine(linesRef.current[enclosingLine - 1] || '');
      if (hdr.type === 'loop') {
        nextCard = {
          loopLine: enclosingLine,
          blockType: hdr.kind,
          iteration: entry.iteration,
          loopVar: hdr.kind === 'for' ? hdr.loopVar : null,
          loopVarValue: hdr.kind === 'for' ? entry.variables?.[hdr.loopVar] : null,
          condition: hdr.kind === 'while' ? stripAliases(hdr.condition) : null,
          conditionResult: hdr.kind === 'while' ? true : null,
          exit: false,
          pulseKey: ++loopPulseCounterRef.current,
          pulseActive: false,
          callDepth: depth,
        };
      }
    }
    activeLoopRef.current = nextCard;
    setActiveLoop(nextCard);
    return nextCard;
  }
  function finishPlayback() {
    animRunningRef.current = false;
    if (!preserveAnimOnEndRef.current) {
      clearAnimationPanel({ stopPlayback: false, animate: true });
    }
    setAnimating(false);
  }
  // Animation Panel -> Clear. Terminal (consoleLines) aur editor (code) ko NAHI chhedta.
  // Same function Setting OFF wale auto-clear ke liye bhi use hota hai (stopPlayback:false = run khud khatam ho chuka hai).
  // animate:true = pehle poora panel (loop + variables + ops + connectors + call frame) EK SAATH loop jaisi fade
  // (0.35s, easeOut) se hota hai, phir wipe — loop aur baaki elements ek hi time pe, ek hi tareeke se jaate hain.
  function clearAnimationPanel({ stopPlayback = true, animate = false } = {}) {
    if (stopPlayback) {
      clearAllPausableTimers();
      pausableClearTimeout(playTimer.current);
      playGenRef.current += 1;
      animQueueRef.current = []; animRunningRef.current = false;
      setIsPaused(false); setAnimating(false);
    }
    if (animate) {
      const gen = playGenRef.current;
      const ms = scaleMs(350);
      if (fadeTimerRef.current) clearTimeout(fadeTimerRef.current);
      setFadeMode('normal');
      fadeTimerRef.current = window.setTimeout(() => {
        // fade ke dauraan naya run/typing shuru ho gaya ho toh uski state mat uda do
        if (playGenRef.current === gen && !animRunningRef.current) {
          clearAnimationPanel({ stopPlayback: false });
          setFadeMode('hold');
          fadeTimerRef.current = window.setTimeout(() => { fadeTimerRef.current = null; setFadeMode(null); }, 500);
        } else {
          fadeTimerRef.current = null; setFadeMode(null);
        }
      }, ms + 40);
      return;
    }
    setLoopFastExit('instant');
    setTimeout(() => setLoopFastExit(false), 800);
    declareAnims.current.clear();
    callAnims.current.clear();
    if (svgFixedRef.current) {
      while (svgFixedRef.current.firstChild) svgFixedRef.current.removeChild(svgFixedRef.current.firstChild);
    }
    pendingPrintConnectorRef.current = null;
    pendingEphemeralConnectorRef.current = null;
    applyPending({}); setRevealedVars({}); setVarOrder([]);
    setTempOrder([]); setTempValues({});
    setActiveOp(null); markActiveLine(null);
    activeConditionRef.current = null; setActiveCondition(null);
    activeLoopRef.current = null; setActiveLoop(null); setLoopPreview(null); setConditionPreview(null);
    deferredLoopLinesRef.current.clear(); releasedLoopLinesRef.current.clear(); loopPulseCounterRef.current = 0;
    activeCallStackRef.current = []; setActiveCallStack([]); resetCallFrame();
    clearDeclareAnims(); clearPrintAnims();
    drawnPrintEventKeysRef.current.clear(); drawnCallEventKeysRef.current.clear();
    setSpawningVar(null); knownVarsRef.current = new Set();
    setPinnedSlot(null); setPinnedSnapshot(null);
  }
  // Terminal -> Clear. Sirf output lines; animation state aur editor untouched.
  function handleTerminalClear() {
    setConsoleLines([]); consoleLinesRef.current = [];
    terminalSeenRef.current = 0; setTerminalUnseen(0); setTerminalLatestVisible(true);
    clearTerminalPeek();
  }
  // Call Stack -> Clear. SIRF call stack (live stack + recorded list); animation panel, terminal, editor untouched.
  // Engine state (activeCallStackRef / recordedCalls / callFrame) ko NAHI chhedta — warna chalti visualisation
  // ka bookkeeping toot jaata hai. Sirf in invocations ko list se chhupa deta hai (ids kabhi reuse nahi hote).
  function handleCallStackClear() {
    setHiddenCallIds((prev) => {
      const next = new Set(prev);
      recordedCallsRef.current.forEach((r) => { if (r.id != null) next.add(r.id); });
      return next;
    });
  }
  // Code Editor -> Clear. Sirf code khaali; animation + terminal preserve (dekho editorClearPreserveRef).
  function handleEditorClear() {
    editorClearPreserveRef.current = true;
    setHazardPopup(null);
    setCursorLine(1); setCursorCol(0);
    setCode('');
  }

  // Pause button dabaate hi Step Back/Forward turant usable dikhne chahiye — abhi tak manual mode
  // shuru nahi hua toh stepCursor state stale/0 hi hogi, isliye button-disable check ke liye
  // auto-play ne ab tak jitna actually FULLY ANIMATE kiya hai (liveEntryIndexRef) wahi "effective"
  // cursor use karo. animatedLogRef.current.length was the wrong signal here: it grows the moment
  // an entry STARTS, not when its animation finishes, so the last entry (e.g. an operation's
  // connector still flying into its variable box) was counted as done immediately and disabled
  // Play/Pause mid-animation. liveEntryIndexRef only advances once an entry's holdMs has elapsed.
  const displayStepCursor = manualMode ? stepCursor : allSteps.filter((s) => s.entryIndex < liveEntryIndexRef.current).length;
  // Play/Pause ab sirf tab disable hota hai jab animate karne ko kuch bacha hi na ho (koi code
  // run hi nahi hua, ya last line tak poori tarah execute ho chuki) — manual step lene se yeh
  // disable NAHI hota, balki resumeFromStep() se wahin se aage chal padta hai.
  const isPlaybackComplete = allSteps.length > 0 && displayStepCursor >= allSteps.length;
  const playDisabled = !allSteps.length || isPlaybackComplete;
  const isLiveAutoPlay = !manualMode && isAnimating; // seedha auto-play chal raha hai (step nahi liya gaya)
  const isShowingPause = isLiveAutoPlay && !isPaused; // sirf ismein hi ⏸ dikhana hai, baaki sab '▶ Play'

  // CS-3.5: which frame the canvas box (.ov-cf) actually renders. Jab selection currently-executing
  // (innermost/top) invocation par hi ho — jo default/auto-followed case hai (dekho CS-3.4) — hum
  // seedha live `callFrame` state use karte hain, taaki har phase-transition/print/return abhi bhi
  // fully reactive rahe (BASE behaviour untouched). Jab user ne ek OLDER, still-on-stack caller entry
  // select ki ho, uska existing (paused) frame state `callFrameStack` se seedha (index se) uthaate
  // hain — woh frame us waqt tak nahi badalta jab tak woh khud wapas current na ho jaaye (dekho
  // patchCallFrame: sirf top-of-stack ko hi patch milta hai), isliye "us invocation ka existing
  // state/info" dikhana yahi guarantee karta hai.
  // CS-5.3: once a recording exists and the run has finished, the CALL STACK pane shows the
  // recorded flow instead of the (now-empty) live stack — see the pane's JSX below. Clicking
  // one of those recorded calls takes priority over everything else this box can show: it's
  // an explicit request to inspect a specific past invocation's captured frame, same idea as
  // CS-3.1's older-caller selection but sourced from `recordedCalls` (post-hoc) instead of
  // `callFrameStack` (live/in-progress).
  // Call Stack ab hamesha recorded list dikhata hai (live + finished dono) — har invocation apne
  // aap record hota hai. Entry click karne par woh invocation ka snapshot khulta hai (agar woh abhi
  // bhi stack pe hai toh uska live paused frame, warna captured snapshot).
  // CS-7: alag "recorded mode" nahi hai — Call Stack ek hi pane hai. Run ke dauraan sirf abhi active
  // (nested, still-running) functions dikhte hain; run khatam hone ke baad poori execution history
  // (har invocation) wahi list mein rehti hai. Har entry ki original index (i) rakhi hai taaki
  // selectedRecordedIdx/highlight pehle jaise recordedCalls ke index se hi kaam kare. Switch-during-run
  // (setting ON) mein jo entry user ne select ki hai woh return ho chuki ho tab bhi list mein bani rehti hai.
  const visibleCallEntries = recordedCalls
    .map((rec, i) => ({ rec, i }))
    .filter(({ rec, i }) => !(rec.id != null && hiddenCallIds.has(rec.id)))
    .filter(({ rec, i }) => !isAnimating || selectedRecordedIdx != null || rec.state === 'running' || i === selectedRecordedIdx);
  // Animation panel pe kuch bhi dikh raha hai? Tabhi uska Clear button active hoga.
  const hasAnimation = Object.keys(revealedVars).length > 0 || varOrder.length > 0 || tempOrder.length > 0
    || !!(activeOp || activeCondition || activeLoop || loopPreview || conditionPreview || callFrame || spawningVar)
    || callFrameStack.length > 0;
  const selectedRecordedCall = selectedRecordedIdx != null ? (recordedCalls[selectedRecordedIdx] ?? null) : null;
  // Snapshot/frozen view khatam: canvas hamesha LIVE (ya replay ka) callFrame dikhata hai. selectedRecordedCall
  // ab sirf "kaunsi invocation replay ho rahi hai" ka highlight/label hai.
  const liveSelectedFrame = null;
  const isSnapshotView = false;
  // Jo function abhi execute ho raha hai (function window mein dikh raha frame) — Call Stack mein highlight.
  const activeRecordedIdx = callFrame ? recordedCalls.findIndex((r) => r.id === callFrame.id) : -1;
  const highlightedRecordedIdx = selectedRecordedCall ? selectedRecordedIdx : activeRecordedIdx;
  // CS-6.4: whichever recorded call becomes selected — by clicking it directly in the list, or by
  // walking there with Previous/Next (which never touches the list at all) — bring that row into
  // view. This is what actually keeps "the selected recorded call and its displayed function
  // frame" in sync as far as the user can see: the frame (displayedCallFrame, below) already
  // re-derives instantly from `selectedRecordedCall` on every change, but without this the list's
  // own highlight could sit scrolled out of sight, silently disagreeing with the frame everyone's
  // now looking at.
  useEffect(() => {
    if (highlightedRecordedIdx == null || highlightedRecordedIdx < 0) return;
    const el = recordedListItemRefs.current[highlightedRecordedIdx];
    if (el && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
  }, [highlightedRecordedIdx, recordedCalls]);
  // CS-6.5: `recordedCalls` itself never shrinks while the user is just inspecting it (browsing
  // via the list or Previous/Next never mutates the recording — only Clear does, and that already
  // resets `selectedRecordedIdx` to null in the same action), so this is a defensive backstop
  // rather than a normally-reachable path. It exists so the recorded flow can never be left
  // pointing at a gone/out-of-range entry — which would desync the list highlight, the frame, and
  // the "N / total" readout from one another and from the Previous/Next enabled state above.
  useEffect(() => {
    if (selectedRecordedIdx != null && selectedRecordedIdx >= recordedCalls.length) {
      setSelectedRecordedIdx(recordedCalls.length ? recordedCalls.length - 1 : null);
    }
  }, [recordedCalls, selectedRecordedIdx]);
  const isCallStackSelectionCurrent = true;
  // Function replay poora hote hi (sirf us invocation jitna chala) highlighter agli function call ki line pe aa jaata hai.
  // Koi nayi visualisation nahi chalti — agla replay tabhi jab user dusri invocation pe click kare.
  // UPDATE: ab replay poora hote hi koi highlight nahi rehta — na agli call-site line, na function ka range.
  useEffect(() => {
    if (isAnimating || !replayActiveRef.current) return;
    replayNextLineRef.current = null;
    markActiveLine(null);
    setSnapHighlightOff(true);
  }, [isAnimating]); // eslint-disable-line react-hooks/exhaustive-deps
  // Call Stack tab band karte hi (aur visualisation chal nahi rahi) editor mein bacha hua koi bhi highlight hata do.
  // Agar visualisation chal rahi hai toh chhedte nahi — woh asli execution highlight hai.
  useEffect(() => {
    if (vizTab === 'callstack' || isAnimatingRef.current) return;
    replayNextLineRef.current = null;
    markActiveLine(null);
    setSnapHighlightOff(true);
  }, [vizTab]); // eslint-disable-line react-hooks/exhaustive-deps
  const displayedCallFrame = isSnapshotView
    ? { ...selectedRecordedCall, rows: selectedRecordedCall.rows || [], phase: 'snapshot', callerLine: null }
    : (liveSelectedFrame ?? callFrame);
  const isDisplayedFrameClosed = !!displayedCallFrame && closedFrameIds.has(displayedCallFrame.id);

  // CALL STACK SNAPSHOT = frozen execution state + required code context.
  // (a) Code context: snapshot select hone par us function ki poori definition (def line se body ke end tak) editor mein
  //     highlight hoti hai aur scroll karke visible kar di jaati hai (def off-screen ho toh bhi), saath mein woh line jahan
  //     execution aakhri baar ruka tha (lastLine).
  // (b) Frozen state: us call ke andar aakhri if/elif/else diamond aur aakhri loop track wahi dikhte hain jaisa execution
  //     ke end pe tha (recordedCalls mein har entry ke saath update hota rehta hai).
  const snapshotCtx = useMemo(() => {
    if (!selectedRecordedCall || snapHighlightOff) return null;
    const range = findFuncRange(lines, selectedRecordedCall.name);
    if (!range) return null;
    // Replay ke dauraan current editor mein us function ki definition highlight hoti hai (frozen lastLine nahi).
    return { defLine: range.defLine, endLine: range.endLine, lastLine: null };
  }, [selectedRecordedCall, code, snapHighlightOff]); // eslint-disable-line react-hooks/exhaustive-deps


  // (a) editor scroll: def line (aur agar possible ho toh last line bhi) viewport mein laao — sirf tab scroll jab pehle se visible na ho
  useEffect(() => {
    if (!snapshotCtx) return;
    const ta = editorTextareaRef.current;
    if (!ta) return;
    const cs = window.getComputedStyle(ta);
    const padT = parseFloat(cs.paddingTop) || 0;
    const lh = parseFloat(cs.lineHeight) || 24.7;
    const viewH = ta.clientHeight;
    const top = padT + (snapshotCtx.defLine - 1) * lh;
    const lastLine = snapshotCtx.lastLine ?? snapshotCtx.defLine;
    const bottom = padT + lastLine * lh;
    const st = ta.scrollTop;
    const fullyVisible = top - lh >= st && bottom <= st + viewH;
    if (!fullyVisible) {
      // def ko upar (ek line ka margin chhod ke) rakho; agar def..last viewport mein fit nahi hota toh bhi def hamesha visible
      ta.scrollTop = Math.max(0, top - lh);
    }
    if (ta.scrollLeft) ta.scrollLeft = 0;
    syncCodeLinesToTextarea();
  }, [snapshotCtx?.defLine, snapshotCtx?.endLine, snapshotCtx?.lastLine, selectedRecordedCall?.id, syncCodeLinesToTextarea]); // eslint-disable-line react-hooks/exhaustive-deps
  // Entry click:
  //  - jo frame abhi canvas pe dikh raha hai uspe click = window band/khol (toggle), pehle jaisa.
  //  - koi COMPLETED invocation pe click = snapshot restore NAHI; us function ko CURRENT editor ki definition se,
  //    us invocation ke recorded arguments ke saath, fresh re-visualise/replay kiya jaata hai (normal animation system).
  const handleCallStackEntryClick = (rec, i) => {
    if (displayedCallFrame && rec.id != null && rec.id === displayedCallFrame.id) {
      setClosedFrameIds((prev) => {
        const next = new Set(prev);
        if (next.has(rec.id)) next.delete(rec.id); else next.add(rec.id);
        return next;
      });
      return;
    }
    // Run chal raha hai aur setting OFF hai: replay shuru nahi hoga.
    if (isAnimating && !allowSwitchDuringRun) return;
    if (rec.state !== 'returned') return; // abhi chal rahi invocation ka replay nahi — sirf completed wali
    replayInvocation(rec, i);
  };
  // Poore editor se SIRF function definitions (aur unke kaam ke simple globals) rakhke, baaki lines blank (line numbers same
  // rehte hain taaki animation/anchors editor se match karein), end mein recorded args ke saath ek call jodke backend se
  // fresh trace lete hain, phir wahi log existing playback pipeline (Visualise jaisa movie replay) se chalta hai.
  const replayInvocation = async (rec, i) => {
    const srcLines = linesRef.current;
    const baseText = srcLines.join('\n');
    const range = findFuncRange(srcLines, rec.name);
    if (!range) { setReplayNotice(`Could not find the definition of ${rec.name}() in the editor, so it cannot be replayed.`); return; }
    // Rebuild the call text using the def line's signature: `*args` must be re-expanded as `*[...]`,
    // `**kwargs` as `**{...}`, and parameters after `*`/`*args` are keyword-only, so they go in as `name=value`.
    // (Passing the collected list/dict as ONE positional argument made `describe({...})` fail for `def describe(**kwargs)`.)
    const defLineText = srcLines[range.defLine - 1] || '';
    const sigMatch = /\(([\s\S]*)\)\s*(?:->[^:]*)?:?\s*$/.exec(defLineText);
    const sigKinds = {};
    let afterVarArgs = false;
    if (sigMatch) {
      let depthSig = 0, curSig = '';
      const rawParts = [];
      for (const ch of sigMatch[1]) {
        if ('([{'.includes(ch)) depthSig++;
        else if (')]}'.includes(ch)) depthSig--;
        if (ch === ',' && depthSig === 0) { rawParts.push(curSig); curSig = ''; } else curSig += ch;
      }
      if (curSig.trim()) rawParts.push(curSig);
      rawParts.forEach((part) => {
        const t = part.trim();
        if (t === '*') { afterVarArgs = true; return; }
        const m = /^(\*\*|\*)?\s*([A-Za-z_]\w*)/.exec(t);
        if (!m) return;
        if (m[1] === '**') sigKinds[m[2]] = 'kwargs';
        else if (m[1] === '*') { sigKinds[m[2]] = 'args'; afterVarArgs = true; }
        else sigKinds[m[2]] = afterVarArgs ? 'kwonly' : 'pos';
      });
    }
    const lits = (rec.rows || []).map((r) => {
      const lit = toPyLiteral(r.argValue);
      if (lit === undefined) return undefined;
      // backend param naam star ke saath bhej sakta hai ('**kwargs' / '*args') — sigKinds ki keys bina star ki hain
      const pname = String(r.param).replace(/^\*{1,2}/, '');
      const kind = sigKinds[pname] || (String(r.param).startsWith('**') ? 'kwargs' : String(r.param).startsWith('*') ? 'args' : undefined);
      if (kind === 'kwargs') return lit === '{}' ? '' : '**' + lit;
      if (kind === 'args') return lit === '[]' ? '' : '*' + lit;
      if (kind === 'kwonly') return pname + '=' + lit;
      return lit;
    });
    if (lits.some((l) => l === undefined)) { setReplayNotice('The recorded arguments for this call are not available for replay.'); return; }
    const keep = new Array(srcLines.length).fill(false);
    srcLines.forEach((ln) => {
      const m = /^def\s+([A-Za-z_]\w*)\s*\(/.exec(ln);
      if (!m) return;
      const r = findFuncRange(srcLines, m[1]);
      if (r) for (let k = r.defLine - 1; k <= r.endLine - 1; k++) keep[k] = true;
    });
    const defText = srcLines.filter((_, k) => keep[k]).join('\n');
    srcLines.forEach((ln, k) => {
      if (keep[k]) return;
      const m = /^([A-Za-z_]\w*)\s*=/.exec(ln);
      if (m && !ln.includes('(') && new RegExp('\\b' + m[1] + '\\b').test(defText)) keep[k] = true;
    });
    const syntheticLine = srcLines.length + 1;
    const callArgsText = lits.filter((l) => l !== '').join(', ');
    // WAITING VARIABLE IN REPLAY: pehle replay sirf bare `add(3, 4)` chalata tha (end mein jodi hui synthetic line, jo log se
    // filter bhi ho jaati hai) — isliye `x = add(3, 4)` wali assignment line log mein aati hi nahi thi aur waiting `x` box
    // kabhi dikhta hi nahi tha. Ab agar original call-site ek simple top-level `name = fn(...)` hai, toh replay ussi
    // ASLI line par `name = fn(<recorded args>)` chalata hai (editor text waisa hi hai, isliye line-based parsing/reorder wahi
    // main run jaisa kaam karta hai: WAIT -> body -> RETURN -> ASSIGN). Agar function ke andar aur calls hain (nested/recursion)
    // toh replay beech mein kat jaata hai aur assignment adhoori reh kar "failed" dikhti — isliye us case mein purana plain-call replay.
    const clForAssign = Number.isInteger(rec.callerLine) ? rec.callerLine : null;
    const clTextForAssign = clForAssign != null ? stripPyComment(srcLines[clForAssign - 1] || '').trimEnd() : '';
    const assignM = clForAssign != null
      ? new RegExp('^([A-Za-z_]\\w*)\\s*=\\s*' + rec.name + '\\s*\\(.*\\)$').exec(clTextForAssign)
      : null;
    const isOneCallRhs = (rhs) => {
      let d = 0;
      for (let q = rhs.indexOf('('); q >= 0 && q < rhs.length; q++) {
        if (rhs[q] === '(') d++;
        else if (rhs[q] === ')') { d--; if (d === 0) return q === rhs.length - 1; }
      }
      return false;
    };
    const defNamesAll = [];
    srcLines.forEach((ln) => { const m = /^def\s+([A-Za-z_]\w*)\s*\(/.exec(ln); if (m) defNamesAll.push(m[1]); });
    let bodyCallsUserFn = false;
    for (let ln = range.defLine + 1; ln <= range.endLine && !bodyCallsUserFn; ln++) {
      const t = stripPyComment(srcLines[ln - 1] || '');
      if (defNamesAll.some((n) => new RegExp('\\b' + n + '\\s*\\(').test(t))) bodyCallsUserFn = true;
    }
    const useAssignReplay = !!assignM && !bodyCallsUserFn && !keep[clForAssign - 1]
      && clForAssign >= 1 && clForAssign <= srcLines.length
      && isOneCallRhs(clTextForAssign.slice(clTextForAssign.indexOf('=') + 1).trim());
    const replayLines = srcLines.map((ln, k) => (keep[k] ? ln : ''));
    if (useAssignReplay) replayLines[clForAssign - 1] = `${assignM[1]} = ${rec.name}(${callArgsText})`;
    const replayCode = replayLines.join('\n') + (useAssignReplay ? '' : '\n' + `${rec.name}(${callArgsText})`);
    setReplayNotice(null);
    const reqId = ++replayRequestRef.current;
    let data;
    try {
      const res = await fetch('http://127.0.0.1:8000/visualize', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: replayCode }),
      });
      data = await res.json();
    } catch (err) {
      setReplayNotice('Could not connect to the backend, so the replay did not run.');
      return;
    }
    // is beech editor badal gaya ya naya click aa gaya: current editor hi source of truth hai, purana replay chhod do
    if (reqId !== replayRequestRef.current || linesRef.current.join('\n') !== baseText) return;
    let log = (data.execution_log || []).filter((e) => e.line !== syntheticLine);
    const firstCall = log.findIndex((e) => (e.call_event === 'call' || e.call_event === 'call+return') && e.function_name === rec.name);
    if (firstCall < 0) { setReplayNotice(`${rec.name}(${callArgsText}) could not be run with the current code.`); return; }
    // connector ka origin: original call-site line (agar editor mein abhi bhi us function ko call karti hai), warna
    // def line (callerLine === definitionLine => connector skip, frame seedha banta hai).
    const cl = Number.isInteger(rec.callerLine) ? rec.callerLine : null;
    const callerText = cl != null ? (srcLines[cl - 1] || '') : '';
    // recursion mein original call-site function ke andar ki hi line hoti hai (jaise `return n * factorial(n - 1)`) — woh bhi valid origin hai
    const callerOk = cl != null && !/^\s*def\s/.test(callerText)
      && new RegExp('\\b' + rec.name + '\\s*\\(').test(callerText);
    log = log.map((e, k) => (k === firstCall ? { ...e, caller_line: callerOk ? cl : range.defLine } : e));
    // Replay sirf is invocation ki APNI body tak chalta hai: jaise hi koi nested/recursive call shuru hoti hai (jaise factorial(5)
    // ke andar factorial(4)), wahin ruk jaata hai — us nested call ki visualisation tabhi chalegi jab user Call Stack mein
    // us invocation par click kare. Highlighter us call-site line (function ke andar) par ruk jaata hai, def pe wapas nahi jaata.
    let stopLine = null;
    const nestedIdx = log.findIndex((e, k) => k > firstCall && (e.call_event === 'call' || e.call_event === 'call+return'));
    if (nestedIdx > firstCall) {
      const nestedName = log[nestedIdx].function_name;
      const lastKept = log[nestedIdx - 1];
      const callRe = nestedName ? new RegExp('\\b' + nestedName + '\\s*\\(') : null;
      const bodyCalls = [];
      for (let ln = range.defLine + 1; ln <= range.endLine; ln++) if (callRe && callRe.test(srcLines[ln - 1] || '')) bodyCalls.push(ln);
      stopLine = (lastKept && bodyCalls.includes(lastKept.line)) ? lastKept.line
        : (bodyCalls.find((ln) => lastKept && ln >= lastKept.line) ?? bodyCalls[0] ?? (lastKept ? lastKept.line : null));
      log = log.slice(0, nestedIdx);
    }

    // Agli (is invocation ke andar nested nahi) invocation ka call-site: replay khatam hote hi highlighter wahan jaayega.
    const recsNow = recordedCallsRef.current;
    const nextRec = recsNow.slice(i + 1).find((r) => (r.depth ?? 1) <= (rec.depth ?? 1));
    replayNextLineRef.current = stopLine != null ? stopLine
      : (nextRec && Number.isInteger(nextRec.callerLine) && nextRec.callerLine <= srcLines.length ? nextRec.callerLine : null);
    replayActiveRef.current = true;
    activeCallStackRef.current = []; setActiveCallStack([]); resetCallFrame();
    // pehle run ka bacha hua loop/condition/op/pin canvas pe na rahe — replay saaf canvas se shuru hota hai
    setActiveLoop(null); activeLoopRef.current = null; setLoopPreview(null);
    activeConditionRef.current = null; setActiveCondition(null); setConditionPreview(null); setActiveOp(null);
    deferredLoopLinesRef.current.clear(); releasedLoopLinesRef.current.clear();
    releasePinnedAnimation();
    setSnapHighlightOff(false); // naya replay: iska highlight dikhna chahiye (khatam hone par effect phir hata dega)
    setSelectedRecordedIdx(i);
    refreshRestoredRef.current = false; setManualMode(false); commitStepCursor(0); setIsPaused(false);
    samplePendingRef.current = true;
    setExecutionLog(log);
    setReplayKey((k) => k + 1);
  };
  // "Visualise" hamesha POORA current program chalata hai — agar abhi koi function-replay log canvas pe hai toh
  // pehle poora program ka fresh log lao, phir normal movie replay.
  const handleVisualiseClick = async () => {
    if (!realTimeVisualize && !replayActiveRef.current && code.trim() !== '') {
      // Real-time OFF: log purana/stale ho sakta hai — current code ka fresh log lao, phir movie ki tarah replay.
      // (manualMode pehle band karna zaroori hai, warna playback effect naya log aate hi manual branch mein ruk jaata hai)
      refreshRestoredRef.current = false; setManualMode(false); commitStepCursor(0); setIsPaused(false);
      await handleVisualize({ movie: true });
      return;
    }
    if (replayActiveRef.current) {
      replayRequestRef.current += 1;
      replayNextLineRef.current = null;
      try {
        const res = await fetch('http://127.0.0.1:8000/visualize', {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code }),
        });
        const data = await res.json();
        samplePendingRef.current = true;
        setExecutionLog(data.execution_log || []);
      } catch (err) { console.error('Could not connect to backend:', err); }
      replayActiveRef.current = false;
      setSelectedRecordedIdx(null);
      setReplayNotice(null);
    }
    refreshRestoredRef.current = false; setManualMode(false); commitStepCursor(0); setIsPaused(false); setReplayKey((k) => k + 1);
  };
  // Call Stack entry par click abhi switch nahi kar sakta (run chal raha + setting OFF) — sirf styling ke liye.
  const isSwitchLocked = isAnimating && !allowSwitchDuringRun;

  // Function frame ki upar wali edge (--cf-top): global variables (var-row, canvas top se 14px neeche, varRowH tall) ho toh
  // frame unke NEECHE se shuru hota hai (pill ka upar ka hissa + gaps = ~28px), warna default 16px.
  // Isse frame chhota (kam height) hota hai aur globals ko apna alag visible area milta hai.
  const cfTopPx = displayedCallFrame && !isDisplayedFrameClosed && varRowH > 0 ? Math.max(16, varRowH + 28) : 16;
  // Frame ke andar animations (if / op / loop) body line se thoda upar (40% - 24px), lekin frame ke header-band ke neeche hi.
  // if/else ke TRUE/FALSE tags diamond centre ke 63px NEECHE se ~24px tak jaate hain (~87px total) —
  // isliye stage-y ko frame ke bottom se 108px upar clamp kiya (min(...)) taaki tag-row frame ki neeche wali
  // boundary se bahar na nikle. Outer max() top-edge wala existing minimum same rakhta hai (short canvas pe top wins).
  const stageYCf = `max(min(calc(40% - 24px), calc(100% - 108px)), ${6 + cfTopPx + 12 + 63 + (tempOrder.length > 0 ? 44 : 0)}px)`;

  return (
    <div className={isPaused ? 'ov-page paused' : 'ov-page'} style={{ '--sv': animSpeed }}>
      <style>{CSS}</style>

      <div className="ov-eyebrow-row">
        <div className="ov-eyebrow">Code Visualizer // Arithmetic Trace</div>
        <div className="ov-toolbar">
          <button ref={samplesBtnRef} className={samplesOpen ? 'ov-btn active' : 'ov-btn'} onClick={() => { setSamplesOpen((o) => !o); setNotesOpen(false); }}>
            ▤ Sample Source Code
          </button>
          <button ref={notesBtnRef} className={notesOpen ? 'ov-btn active' : 'ov-btn'}
            onClick={() => { setNotesOpen((o) => !o); setSamplesOpen(false); markNotesSeen(); }}>
            ⓘ Info{hasUnreadNotes && <span className="ov-btn-dot" />}
          </button>
          <button className="ov-btn ov-btn-primary" onClick={handleVisualiseClick}>▶ Visualise</button>
          <button
            className={
              playDisabled
                ? (pressPreview ? 'ov-btn active ov-btn-disabled' : 'ov-btn ov-btn-disabled')
                : (isShowingPause ? 'ov-btn' : 'ov-btn active')
            }
            aria-disabled={playDisabled}
            aria-label={isShowingPause ? 'Pause' : 'Play'}
            title={isShowingPause ? 'Pause' : 'Play'}
            onClick={() => {
              if (playDisabled) return;
              if (isLiveAutoPlay) setIsPaused((p) => !p);
              else resumeFromStep();
            }}
            onMouseDown={() => { if (playDisabled) setPressPreview(true); }}
            onMouseUp={() => setPressPreview(false)}
            onMouseLeave={() => setPressPreview(false)}
            onTouchStart={() => { if (playDisabled) setPressPreview(true); }}
            onTouchEnd={() => setPressPreview(false)}
            onTouchCancel={() => setPressPreview(false)}
          >
            {isShowingPause ? '⏸' : '▶'}
          </button>
          <button className="ov-btn" aria-label="Step back" title="Step back" disabled={displayStepCursor <= 0} onClick={stepBackward}>⏮</button>
          <button className="ov-btn" disabled={!allSteps.length || displayStepCursor >= allSteps.length} aria-label="Step forward" title="Step forward" onClick={stepForward}>⏭</button>
          <button className={terminalVisible ? 'ov-btn active' : 'ov-btn'} onClick={() => setTerminalVisible((v) => !v)}>▤ Terminal</button>
          <button className="ov-btn" onClick={handleReset}>Reset</button>
          {pinnedSlot && (
            <button className="ov-btn active" title="Unpin the selected animation and go back to the normal layout"
              onClick={releasePinnedAnimation}>📌 Release Focus</button>
          )}
          <div className="ov-speed-ctrl" title="Animation speed">
            <button
              className={speedMode === 'scope' ? 'ov-speed-mode-btn active' : 'ov-speed-mode-btn'}
              onClick={() => setSpeedMode((m) => (m === 'global' ? 'scope' : 'global'))}
              title="Toggle Global / Scope speed mode"
            >
              {speedMode === 'scope' ? 'Scope' : 'Global'}
            </button>
            <span className="ov-speed-lbl">{speedMode === 'scope' ? 'Default' : 'Speed'}</span>
            <input
              type="range" min={0.25} max={3} step={0.25} value={animSpeed}
              onChange={(e) => setAnimSpeed(parseFloat(e.target.value))}
              onWheel={(e) => {
                // drag ke saath-saath scroll se bhi speed adjust ho — scroll up = speed badhe,
                // scroll down = speed ghate, 0.25 ke steps mein (slider ke step jitna hi)
                e.preventDefault();
                const delta = e.deltaY < 0 ? 0.25 : -0.25;
                setAnimSpeed((s) => Math.min(3, Math.max(0.25, Math.round((s + delta) * 100) / 100)));
              }}
              className="ov-speed-slider"
            />
            <span className="ov-speed-val">{animSpeed}×</span>
          </div>
          <div className="ov-settings-wrap">
            <button ref={settingsBtnRef} className={settingsOpen ? 'ov-btn active' : 'ov-btn'}
              aria-label="Settings" title="Settings" aria-expanded={settingsOpen}
              onClick={() => setSettingsOpen((o) => !o)}>⚙️</button>
            {settingsOpen && (
              <div className="ov-settings-panel" ref={settingsPanelRef}>
                <div className="ov-settings-title">Settings</div>
                <label className="ov-settings-row">
                  <span className="ov-settings-label">Close error popup when clicking in editor</span>
                  <input type="checkbox" role="switch" className="ov-switch"
                    checked={closeErrorPopupOnEditorClick}
                    onChange={(e) => setCloseErrorPopupOnEditorClick(e.target.checked)} />
                </label>
                <label className="ov-settings-row">
                  <span className="ov-settings-label">Allow Call Stack function switching during execution</span>
                  <input type="checkbox" role="switch" className="ov-switch"
                    checked={allowSwitchDuringRun}
                    onChange={(e) => setAllowSwitchDuringRun(e.target.checked)} />
                </label>
                <label className="ov-settings-row" title="ON: the animation panel stays as-is after the visualization ends. OFF: it is cleared automatically (terminal is kept).">
                  <span className="ov-settings-label">Preserve animation panel after visualization ends</span>
                  <input type="checkbox" role="switch" className="ov-switch"
                    checked={preserveAnimOnEnd}
                    onChange={(e) => setPreserveAnimOnEnd(e.target.checked)} />
                </label>
                <label className="ov-settings-row" title="ON: visualization updates as you type. OFF: only when you click Visualise.">
                  <span className="ov-settings-label">Real-time Visualizer</span>
                  <input type="checkbox" role="switch" className="ov-switch"
                    checked={realTimeVisualize}
                    onChange={(e) => setRealTimeVisualize(e.target.checked)} />
                </label>
              </div>
            )}
          </div>
        </div>
        {speedMode === 'scope' && scopeInfo.scopeOrder.length > 0 && (
          <div className="ov-scope-speed-panel">
            <span className="ov-scope-speed-panel-lbl">Per-scope speed:</span>
            {scopeInfo.scopeOrder.map((id) => {
              const meta = scopeInfo.scopeMeta[id];
              const overridden = scopeSpeeds[id];
              const shown = overridden ?? animSpeed;
              return (
                <div key={id} className="ov-scope-speed-row">
                  <span className={'ov-scope-speed-tag ' + meta.kind}>
                    {meta.kind === 'loop' ? '↻' : '◇'} {meta.label}
                  </span>
                  <input
                    type="range" min={0.25} max={3} step={0.25} value={shown}
                    onChange={(e) => {
                      const v = parseFloat(e.target.value);
                      setScopeSpeeds((s) => ({ ...s, [id]: v }));
                    }}
                    className="ov-speed-slider small"
                  />
                  <span className="ov-speed-val">{shown}×</span>
                  {overridden != null && (
                    <button
                      className="ov-scope-speed-reset" title="Reset to default speed"
                      onClick={() => setScopeSpeeds((s) => { const n = { ...s }; delete n[id]; return n; })}
                    >✕</button>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="ov-window">
        <div className="ov-titlebar">
          <div className="ov-traffic"><i style={{ background: '#ff5f56' }} /><i style={{ background: '#ffbd2e' }} /><i style={{ background: '#27c93f' }} /></div>
          <div className="ov-wintitle">CODE.VISUALIZER — ARITHMETIC ENGINE</div>
        </div>
        <div className="ov-tabbar">
          <div className="ov-tab active"><span className="ov-dot" />editor.py</div>
          <div className="ov-tab"><span className="ov-dot js" />server.py</div>
        </div>

        <div className="ov-winbody">
          <div className="ov-activitybar">
            <div className="ov-ic on"><svg viewBox="0 0 24 24"><path d="M4 4h7l2 2h7v12H4z" /></svg></div>
            <div className="ov-ic"><svg viewBox="0 0 24 24"><circle cx="11" cy="11" r="7" /><path d="M20 20l-3.5-3.5" /></svg></div>
            <div className="ov-ic"><svg viewBox="0 0 24 24"><circle cx="6" cy="6" r="2" /><circle cx="6" cy="18" r="2" /><circle cx="18" cy="12" r="2" /><path d="M6 8v8M8 6h6M8 18h6" /></svg></div>
          </div>

          <div className="ov-sidebar">
            <div className="ov-sb-hdr">Explorer</div>
            <div className="ov-tree-item folder">PROJECT</div>
            <div className="ov-tree-item">server.py</div>
            <div className="ov-tree-item">trace_engine.py</div>
            <div className="ov-tree-item active">App.jsx</div>
          </div>

          <div className="ov-editor-area">
            {/* LEFT: code pane */}
            <div className={panningPane === 'editor' ? 'ov-code-pane panning' : 'ov-code-pane'} ref={codePaneRef}
                 onMouseDown={(e) => {
                   if (closeErrorPopupOnEditorClick && e.button === 0 && !e.target.closest('.ov-hazard-icon')) setHazardPopup(null);
                   beginPan(e, 'editor');
                 }}
                 onContextMenu={(e) => e.preventDefault()}>
              <div className="ov-breadcrumb">
                <span>src <span className="ov-sep">›</span> core <span className="ov-sep">›</span> <span className="ov-hi">editor.py</span></span>
                <div className="ov-pane-actions">
                  <button type="button" className="ov-pane-reset" title="Clear the code editor (animation panel and terminal are kept)"
                    disabled={!code} onClick={handleEditorClear}>✕ Clear</button>
                  <button type="button" className="ov-pane-reset" title="Reset zoom and position of the editor"
                    disabled={editorViewIsDefault} onClick={() => resetPaneView('editor')}>⤢ Reset size</button>
                </div>
              </div>
              <div className="ov-code-clip">
              <div className="ov-code-scroll" ref={codeScrollRef}
                   onScroll={(e) => {
                     // overflow:hidden container ko bhi browser (focus/selection reveal) scroll kar sakta hai —
                     // asli scroller sirf textarea hai, isliye yeh hamesha 0 pe rehna chahiye
                     const el = e.currentTarget;
                     if (el.scrollTop || el.scrollLeft) { el.scrollTop = 0; el.scrollLeft = 0; }
                   }}
                   style={{ transform: `translate(${editorPan.x}px, ${editorPan.y}px) scale(${editorZoom})`, transformOrigin: 'top center',
                            opacity: resetFade ? 0 : 1, transition: resetFade ? 'opacity .15s ease-out' : 'none' }}>
                <div className="ov-code-lines" ref={codeLinesRef}>
                  {lines.map((l, i) => {
                    const lineNo = i + 1;
                    const isActive = activeLine === lineNo; // sirf visualization chalte waqt — dikhata hai ki iss line ka execution chal raha hai
                    const isCursorLine = cursorLine === lineNo; // jahan bhi cursor hai, us line pe hamesha rehta hai
                    const activeCondStyle = isActive && activeCondition && activeCondition.resolved
                      ? { boxShadow: `inset 3px 0 0 ${activeCondition.result ? '#3affc0' : '#ff4a6a'}` }
                      : undefined;
                    return (
                      <div key={i} ref={(el) => { lineRefs.current[lineNo] = el; }}
                           className={
                             'ov-code-line'
                             + (isActive ? ' active' : '')
                             + (isActive && snapshotCtx ? ' snap-active' : '') // Call Stack se function select hai: visualised line ka alag (violet) highlighter
                             + (isCursorLine ? ' cursor-line' : '')
                             + (snapshotCtx && lineNo >= snapshotCtx.defLine && lineNo <= snapshotCtx.endLine ? ' snap-fn' : '')
                             + (snapshotCtx && lineNo === snapshotCtx.defLine ? ' snap-def' : '')
                             + (snapshotCtx && lineNo === snapshotCtx.lastLine ? ' snap-last' : '')
                           }
                           style={activeCondStyle}>
                        <span className="ov-ln">{lineNo}</span>
                        <span className="ov-hazard-gutter">
                          {lineNo !== cursorLine && perLineHazards[lineNo] && (
                            Object.entries(groupHazards(perLineHazards[lineNo])).map(([type, msgs]) => (
                              <button key={type}
                                className={hazardPopup && hazardPopup.line === lineNo && hazardPopup.type === type ? 'ov-hazard-icon open' : 'ov-hazard-icon'}
                                style={{ color: HAZARD_TYPES[type].color, '--icon-color': HAZARD_TYPES[type].color }}
                                onClick={(ev) => {
                                  ev.stopPropagation();
                                  // popup editor ke LEFT (sidebar ke upar) khulta hai — code/icons kuch hide nahi hota.
                                  // Position click ke waqt hi nikaal lete hain (top = icon ki line, right = code-pane ka left edge).
                                  const iconRect = ev.currentTarget.getBoundingClientRect();
                                  // popup ab icon ke seedha LEFT mein, icon ke saath vertically aligned khulta hai
                                  // aur ek chhota arrow (notch) usi icon ki taraf point karta hai
                                  setHazardPopup((p) => (p && p.line === lineNo && p.type === type) ? null : {
                                    line: lineNo, type,
                                    cy: iconRect.top + iconRect.height / 2,
                                    iconLeft: iconRect.left,
                                  });
                                }}>
                                <HazardIcon type={type} />
                              </button>
                            ))
                          )}
                          {hazardPopup && hazardPopup.line === lineNo && perLineHazards[lineNo] && groupHazards(perLineHazards[lineNo])[hazardPopup.type] && createPortal(
                            <div className="ov-hazard-popup"
                                 style={(() => {
                                   const popupTop = Math.max(8, Math.min(hazardPopup.cy - 22, window.innerHeight - 150));
                                   return {
                                     '--hz-color': HAZARD_TYPES[hazardPopup.type].color,
                                     '--arrow-y': `${hazardPopup.cy - popupTop}px`,
                                     left: Math.max(8, hazardPopup.iconLeft - 14 - HAZARD_POPUP_W),
                                     top: popupTop,
                                   };
                                 })()}
                                 onMouseDown={(ev) => ev.stopPropagation()}>
                              <div className="ov-hazard-popup-title" style={{ color: HAZARD_TYPES[hazardPopup.type].color }}>{HAZARD_TYPES[hazardPopup.type].label}</div>
                              {groupHazards(perLineHazards[lineNo])[hazardPopup.type].map((msg, mi) => (
                                <div key={mi} className="ov-hazard-popup-row">{msg}</div>
                              ))}
                            </div>,
                            document.body
                          )}
                        </span>
                        <span className="ov-code-text" ref={(el) => { codeTextRefs.current[lineNo] = el; }}>{renderTokens(l) || '\u00A0'}</span>
                        <span ref={(el) => { anchorRefs.current[lineNo] = el; }} data-connector-target={`line:${lineNo}`}
                              className={isActive ? 'ov-anchor-dot show' : 'ov-anchor-dot'} />
                      </div>
                    );
                  })}
                </div>
                <span className="ov-custom-caret" ref={caretElRef} style={{ width: `${CARET_WIDTH}px` }} />
                <textarea
                  ref={editorTextareaRef}
                  value={code}
                  onKeyDown={handleEditorKeyDown}
                  onChange={(e) => {
                    const raw = e.target.value;
                    const inType = (e.nativeEvent && e.nativeEvent.inputType) || '';
                    pasteReleaseRef.current = inType.startsWith('insertFromPaste') || inType === 'insertFromDrop';
                    const clean = sanitizeEditorText(raw);
                    // paste ke saath aaye invisible chars hata diye toh caret ko sahi jagah par rakhne ke liye
                    // existing pendingSelectionRef mechanism use karte hain
                    const caret = clean === raw ? e.target.selectionStart : sanitizeEditorText(raw.slice(0, e.target.selectionStart)).length;
                    if (clean !== raw) pendingSelectionRef.current = { start: caret, end: caret, value: clean };
                    setCode(clean);
                    const before = clean.slice(0, caret);
                    const beforeLines = before.split('\n');
                    setCursorLine(beforeLines.length);
                    setCursorCol(beforeLines[beforeLines.length - 1].length);
                  }}
                  onSelect={(e) => {
                    const before = e.target.value.slice(0, e.target.selectionStart);
                    const beforeLines = before.split('\n');
                    setCursorLine(beforeLines.length);
                    setCursorCol(beforeLines[beforeLines.length - 1].length);
                  }}
                  onScroll={() => {
                    // Single-scroller model: textarea hi scroll hota hai, highlighted lines ka wrapper
                    // uske offset ko follow karta hai (syncCodeLinesToTextarea). Pehle textarea aur
                    // .ov-code-scroll DONO scroll containers the (dono ke apne scrollbars — isliye
                    // 4 scrollbars dikhte the, aur textarea code-scroll ke saath khud bhi khisak jaata tha).
                    syncCodeLinesToTextarea();
                    updateCaretPosition();
                    setHazardPopup(null); // popup fixed hai — scroll pe icon se alag na ho, isliye band
                  }}
                  spellCheck={false}
                  className="ov-textarea"
                  placeholder="type here..."
                />
              </div>
              </div>
            </div>

            {/* RIGHT: viz pane */}
            <div className={panningPane === 'viz' ? 'ov-viz-pane panning' : 'ov-viz-pane'} ref={vizPaneRef}
                 onMouseDown={(e) => beginPan(e, 'viz')}
                 onContextMenu={(e) => e.preventDefault()}>
              <div className="ov-viz-breadcrumb">
                <div className="ov-viz-tabs">
                  <button type="button" className={vizTab === 'animation' ? 'ov-viz-tab active' : 'ov-viz-tab'} onClick={() => { if (vizTab === 'callstack') callStackUserClosedRef.current = true; setVizTab('animation'); }}>OUTPUT: Visualization</button>
                  {hasFunction && (
                  <button
                    type="button"
                    className={[
                      'ov-viz-tab',
                      vizTab === 'callstack' ? 'active' : '',
                    ].filter(Boolean).join(' ')}
                    onClick={() => {
                      const opening = vizTab !== 'callstack';
                      callStackUserClosedRef.current = !opening;
                      setVizTab(opening ? 'callstack' : 'animation');
                    }}
                  >
                    {/* CS-7.1: the tab itself already says which mode is behind it — RECORDED once
                        a finished run has something to replay, plain CALL STACK otherwise — so the
                        distinction is visible even before the pane is opened, not just once inside
                        it (see the sidepane title below for the same wording once open). */}
                    <span>
                      {vizTab === 'callstack'
                        ? 'CALL STACK ✕'
                        : 'CALL STACK'}
                    </span>
                    {/* CS-4.1 / CS-4.2: live-update indicator lives on the TAB itself (not just the
                        sidepane title) so it's visible even while the Call Stack pane is closed.
                        The wrapper + dot now stay mounted at all times (not gated on `isAnimating`)
                        so a flash that's still mid-animation when execution ends never gets cut off
                        by an unmount — it always finishes and eases back on its own. `.active`
                        toggles the breathing pulse + glow while a run is live; dropping it lets the
                        dot transition (CSS `transition`, not a keyframe swap) smoothly back down to
                        its dim "normal inactive state" instead of snapping. The one-shot ring flash
                        is separately gated on `callStackChangeKey > 0` (skips the very first mount,
                        matches the CS-4.2 effect's own first-render skip) so it fires purely on real
                        push/pop events, independent of whether the run happens to still be live. */}
                    <span
                      className="ov-callstack-live"
                      aria-label="call stack"
                    >
                      <span className={[
                        'ov-callstack-live-dot',
                        isAnimating ? 'active' : '',
                      ].filter(Boolean).join(' ')}>
                        {callStackChangeKey > 0 && (
                          <span key={callStackChangeKey} className="ov-callstack-live-flash" />
                        )}
                      </span>
                    </span>
                  </button>
                  )}
                </div>
                <div className="ov-pane-actions">
                  <button type="button" className="ov-pane-reset" title="Clear the animation panel (editor and terminal are kept)"
                    disabled={!hasAnimation} onClick={() => clearAnimationPanel({ animate: true })}>✕ Clear</button>
                  <button type="button" className="ov-pane-reset" title="Reset zoom and position of the animation panel"
                    disabled={vizViewIsDefault} onClick={() => resetPaneView('viz')}>⤢ Reset size</button>
                </div>
              </div>
              <div className="ov-viz-stage-row">
              {/* Background layer (grid + circular shadow) ab .ov-viz-clip ke andar nahi, seedha
                  .ov-viz-stage-row ka child hai — iski width isliye hamesha POORE row (pane) jitni
                  hi rehti hai, chahe call-stack sidepane ya call-frames rail khule ho ya band. Pehle
                  yeh .ov-viz-clip (flex:1) ke andar tha, aur jab sidepane khulta tha clip khud
                  sikud jaata tha — us sikudte hue container ke % background-position/inset ki wajah
                  se grid aur vignette-shadow dono visually "hil" jaate the. Ab row-level par hone se
                  na grid hilta hai na shadow; sirf animations apni % positions ke hisaab se move
                  karte hain. Extra hissa stage-row ke apne overflow:hidden se crop hota hai
                  (neeche CSS). Sidepane/rail apna opaque background rakhte hain aur (position:relative
                  hone ki wajah se) is layer ke upar hi paint hote hain, jaisa pehle dikhta tha. */}
              <div className="ov-viz-bg"
                   style={{
                     top: -vizBgOffset,
                     height: `calc(100% + ${vizBgOffset + (terminalVisible ? terminalHeight : 0)}px)`,
                   }}>
                <div className="ov-viz-grid"
                     style={{ backgroundPosition: `calc(50% + ${vizPan.x}px) calc(50% + ${vizPan.y}px)`, backgroundSize: `${34 * vizZoom}px ${34 * vizZoom}px` }} />
                <div className="ov-viz-vig-glow" />
                <div className="ov-viz-vig-edge" />
              </div>
              <div className="ov-viz-clip">
              <motion.div className="ov-canvas-wrap"
                   initial={false}
                   animate={{ opacity: fadeMode ? 0 : 1 }}
                   transition={{ opacity: { duration: fadeDur, ease: 'easeOut', type: 'tween' } }}
                   style={{ x: vizPan.x, y: vizPan.y, scale: vizZoom, '--stage-y': displayedCallFrame && !isDisplayedFrameClosed ? stageYCf : stageY, '--stage-y-base': stageY, '--cf-top': `${cfTopPx}px`,
                          // function window ke andar: TRUE/FALSE tag-row (~181px wide, diamond pe centred) ka half-width ~91px +
                          // frame inset/border (~8px) + gap => right slot ko edge se 108px andar rakho. Frame nahi hai toh default clamp (71px) hi rehta hai.
                          ...(displayedCallFrame && !isDisplayedFrameClosed ? { '--slot-right': 'min(87.5%, calc(100% - 108px))' } : {}) }}>

{displayedCallFrame && (
                  <div
                    className={[
                      'ov-cf',
                      isDisplayedFrameClosed ? 'ov-cf-closed' : '',
                    ].filter(Boolean).join(' ')}
                    key={displayedCallFrame.id}
                    data-phase={displayedCallFrame.phase}
                    aria-hidden={isDisplayedFrameClosed || undefined}
                  >
                    <div className="ov-cf-header">
                      <span className="ov-cf-fn">{'\u0192'}</span>
                      <span className="ov-cf-name">{displayedCallFrame.name}</span>
                      <span className="ov-cf-sig">({displayedCallFrame.rows.map((r) => r.param).join(', ')})</span>
                      {/* CS-6.2: which recorded invocation this frame belongs to — its position in
                          the overall recorded flow (1-based, matches the Nth-invocation-overall
                          `order` recorded at call-time, not just a stack depth) plus its function
                          name, shown right alongside the frame it now displays so switching between
                          recorded calls always makes clear which one is on screen. */}
                      {selectedRecordedCall && (
                        <span className="ov-cf-recorded-pos">
                          replay · call {selectedRecordedCall.order} · {selectedRecordedCall.name}()
                        </span>
                      )}
                    </div>
                    {/* Print box ab track ke saath ek hi container mein, track ke NEECHE — pehle woh frame ki 54% height pe
                        alag se tika tha aur chhoti window mein args row se takra ke merge ho jaata tha. */}
                    <div className="ov-cf-lower"
                      style={isCallStackSelectionCurrent && displayedCallFrame.printMessage != null
                        ? { '--cf-need': `${displayedCallFrame.rows.length * 46 - 8 + 39 + 16}px` } : undefined}>
                    <div className="ov-cf-track">
                      <div className="ov-cf-inputs">
                        {displayedCallFrame.rows.map((r, i) => (
                          <div className="ov-cf-row" key={i}>
                            <div className="ov-cf-port ov-cf-arg" title="argument">
                              <span className="ov-cf-port-label">Argument</span>
                              <span className="ov-cf-port-val">{fmtCallValue(r.argValue)}</span>
                            </div>
                            <div className="ov-cf-wire ov-cf-wire-arg" />
                            <div className="ov-cf-port ov-cf-param" title="parameter">
                              <span className="ov-cf-port-label ov-ident">{r.param}</span>
                              <span className="ov-cf-port-val">{fmtCallValue(r.paramValue)}</span>
                            </div>
                          </div>
                        ))}
                      </div>
                      <div className="ov-cf-wire ov-cf-wire-body"><span className="ov-cf-body-label">body</span></div>
                      <div ref={isCallStackSelectionCurrent ? callFrameReturnRef : undefined} className="ov-cf-port ov-cf-ret" title="return value">
                        <span className="ov-cf-port-label">return</span>
                        <span className="ov-cf-port-val">{displayedCallFrame.hasReturn ? fmtCallValue(displayedCallFrame.returnValue) : '\u00b7'}</span>
                      </div>
                    </div>
                    {isCallStackSelectionCurrent && displayedCallFrame.printMessage != null && (
                      <div ref={callFramePrintRef} className="ov-cf-print">
                        <span className="ov-cf-print-dot" />
                        <span>Printing... {displayedCallFrame.printMessage} in terminal</span>
                      </div>
                    )}
                    </div>
                  </div>
                )}
                <div ref={setVarRowEl} className={samplesOpen ? 'ov-var-row panel-open' : 'ov-var-row'}>
                  {[...varOrder, ...Object.keys(pendingVars).filter((n) => !varOrder.includes(n))].map((name) => {
                    // Once this variable is pinned, its center snapshot becomes the single
                    // live DOM target. Keeping the top copy mounted would give connectors
                    // two possible locations and make the line appear detached.
                    if (pinnedSlot === 'variable' && pinnedSnapshot?.name === name) return null;
                    const isActive = activeOp && (activeOp.opA === name || activeOp.opB === name || activeOp.resultName === name);
                    // x = fn(...) WAITING state: purani value (agar thi) dim rehti hai, nayi nahi dikhti jab tak return na aaye
                    const pendState = pendingVars[name];
                    const hasShownVal = varOrder.includes(name);
                    return (
                      <motion.div key={name} ref={(el) => { boxRefs.current[name] = el; }}
                        style={pendState ? { outline: `2px dashed ${pendState === 'failed' ? '#f87171' : '#fbbf24'}`, outlineOffset: 2 } : undefined} data-connector-target={`variable:${name}`} layout="position" layoutId={`varbox-${name}`}
                        transition={{ layout: { duration: scaleSec(FLY_MS), ease: [0.22, 0.78, 0.36, 1], type: 'tween' } }}
                        title={pendState ? (pendState === 'failed' ? 'call failed \u2014 no return value' : 'waiting for the function to return') : undefined}
                        initial={pendState ? { opacity: 0, scale: 0.82, y: -8 } : { opacity: 0, scale: 1 }}
                        animate={pendState
                          ? { opacity: 1, scale: 1, y: 0, transition: { duration: scaleSec(0.34), ease: [0.22, 1, 0.36, 1], type: 'tween' } }
                          : { opacity: 1, scale: 1, transition: { duration: scaleSec(FLY_MS), ease: [0.16, 1, 0.3, 1], type: 'tween' } }}
                            onClick={(e) => {
                          e.stopPropagation();
                          pinSlot('variable', { name, value: revealedVars[name] });
                        }}
                        className={
                          'ov-varbox'
                          + (isActive ? ' active' : '')
                          + (pendState ? (pendState === 'failed' ? ' pending failed' : ' pending') : '')
                          + (pinnedSlot === 'variable' && pinnedSnapshot?.name === name ? ' selected-source' : '')
                        }>
                        <div className="ov-varbox-name">{dispNameScoped(name)}</div>
                        <div className={'ov-varbox-val-wrap' + (pendState && pendState !== 'failed' && !hasShownVal ? ' waiting-dots' : '')}>
                          <AnimatePresence mode="popLayout" initial={false}>
                            <motion.div key={pendState && !hasShownVal ? `pending-${pendState}` : revealedVars[name]} className="ov-varbox-val"
                              initial={{ opacity: 0, y: -10 }} animate={{ opacity: pendState && hasShownVal ? 0.35 : 1, y: 0 }} exit={{ opacity: 0, y: 10 }}
                              transition={{ duration: scaleSec(0.28), ease: 'easeOut' }}>
                              {pendState && !hasShownVal ? (pendState === 'failed' ? '\u2715' : '\u2026') : String(revealedVars[name])}
                            </motion.div>
                          </AnimatePresence>
                        </div>
                        {/* NOTE: pehle yahan ek extra "waiting…" text line thi jo box ko baaki variables se lamba bana deti thi.
                            Ab box ka size har variable jaisa hi hai — waiting state dashed outline + amber naam + pulsing "…" se dikhti hai. */}
                      </motion.div>
                    );
                  })}
                  <LitRow op={pinnedSlot === 'op' ? pinnedSnapshot : activeOp} litRefs={litRefs} inline />
                </div>

                {tempOrder.length > 0 && (
                  <div className={samplesOpen ? 'ov-temp-row panel-open' : 'ov-temp-row'}>
                    {tempOrder.map((id) => (
                      <motion.div key={id} ref={(el) => { tempRefs.current[id] = el; }}
                        initial={{ opacity: 0, scale: 0.6 }} animate={{ opacity: 1, scale: 1 }}
                        transition={{ duration: scaleSec(0.3), ease: 'easeOut' }}
                        className="ov-tempbox">
                        {String(tempValues[id])}
                      </motion.div>
                    ))}
                  </div>
                )}


                {pinnedSlot === 'variable' && pinnedSnapshot && (
                  <motion.div
                    className="ov-selected-component ov-selected-variable"
                    ref={(el) => { boxRefs.current[pinnedSnapshot.name] = el; }}
                    data-connector-target={`variable:${pinnedSnapshot.name}`}
                    onClick={(e) => { e.stopPropagation(); releasePinnedAnimation(); }}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    transition={{ duration: scaleSec(0.25), ease: 'easeOut' }}
                  >
                    <div className="ov-varbox-name">{dispNameScoped(pinnedSnapshot.name)}</div>
                    <div className="ov-varbox-val-static">{String(pinnedSnapshot.value)}</div>
                  </motion.div>
                )}

                {pinnedSlot === 'op' && pinnedSnapshot && (
                  <motion.div
                    className="ov-selected-component ov-selected-op"
                    ref={coreRef}
                    data-connector-target="op"
                    onClick={(e) => { e.stopPropagation(); releasePinnedAnimation(); }}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    transition={{ duration: scaleSec(0.25), ease: 'easeOut' }}
                  >
                    <span className="ov-core-symbol">{OP_SYMBOLS[pinnedSnapshot.operator]}</span>
                  </motion.div>
                )}

                {pinnedCondition && pinnedCondition.blockType !== 'else' && (
                  <motion.div
                    className={'ov-selected-component ov-selected-condition' + (pinnedCondition.blockType === 'match' ? ' switch' : '')}
                    onClick={(e) => { e.stopPropagation(); releasePinnedAnimation(); }}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    transition={{ duration: scaleSec(0.25), ease: 'easeOut' }}
                  >
                    {pinnedCondition.blockType === 'match' ? (
                      <SwitchFlow cond={pinnedCondition} pillRef={diamondRef} />
                    ) : (
                    <>
                    <div ref={diamondRef} data-connector-target="condition" className={'ov-diamond' + (pinnedCondition.resolved ? (pinnedCondition.result ? ' true' : ' false') : '')}>
                      <div className="ov-diamond-kind">{pinnedCondition.blockType}</div>
                      <div className="ov-diamond-shape" />
                      <div className="ov-diamond-label">{pinnedCondition.text}</div>
                    </div>
                    <div className="ov-branch-row">
                      <div className={'ov-branch-tag true' + (pinnedCondition.resolved && pinnedCondition.result ? ' taken' : '')}>TRUE</div>
                      <div className={'ov-branch-tag false' + (pinnedCondition.resolved && !pinnedCondition.result ? ' taken' : '')}>FALSE</div>
                    </div>
                    </>
                    )}
                  </motion.div>
                )}

                {pinnedCondition && pinnedCondition.blockType === 'else' && (
                  <motion.div
                    className="ov-selected-component ov-selected-condition"
                    onClick={(e) => { e.stopPropagation(); releasePinnedAnimation(); }}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    transition={{ duration: scaleSec(0.25), ease: 'easeOut' }}
                  >
                    <div ref={diamondRef} data-connector-target="condition" className="ov-branch-tag true taken ov-branch-tag-solo">ELSE ↳ FALLBACK</div>
                  </motion.div>
                )}

                {pinnedSlot === 'loop' && pinnedSnapshot && (
                  <motion.div
                    className="ov-selected-component ov-selected-loop ov-loop-live-selected"
                    onClick={(e) => { e.stopPropagation(); releasePinnedAnimation(); }}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    transition={{ duration: scaleSec(0.25), ease: 'easeOut' }}
                  >
                    <div className="ov-loop-stage">
                      <svg className="ov-loop-track-svg" viewBox="0 0 142 92">
                        <path className="ov-loop-track-path" d="M71,10 A62,36 0 1,1 70.98,10" />
                        {(activeLoop || pinnedSnapshot) && (
                          <circle
                            cx="71"
                            cy="10"
                            r="3.8"
                            key={activeLoop?.pulseKey ?? `pinned-loop-resting-${pinnedSnapshot.iteration ?? 'ball'}`}
                            className={'ov-loop-pulse-dot' + ((activeLoop || pinnedSnapshot).exit ? ' exit' : '')}
                          >
                            {activeLoop?.pulseActive && (
                              <animateMotion
                                ref={loopDotAnimRef}
                                dur={`${scaleMs(LOOP_PULSE_MS) / 1000}s`}
                                fill="freeze"
                                path="M0,0 A62,36 0 1,1 -0.02,0"
                              />
                            )}
                          </circle>
                        )}
                      </svg>
                      <span className="ov-loop-return-arrow">↺</span>
                      <div ref={loopNodeRef} data-connector-target="loop" className={'ov-loop-node ' + (activeLoop || pinnedSnapshot).blockType + ((activeLoop || pinnedSnapshot).blockType === 'while' && (activeLoop || pinnedSnapshot).conditionResult != null ? ((activeLoop || pinnedSnapshot).conditionResult ? ' true' : ' false') : '') + ((activeLoop || pinnedSnapshot).exit ? ' exit' : '')}>
                        <div className="ov-diamond-kind">{(activeLoop || pinnedSnapshot).blockType}</div>
                        {(activeLoop || pinnedSnapshot).blockType === 'for' ? (
                          <div className="ov-loop-node-text"><span className="ov-loop-node-var">{dispName((activeLoop || pinnedSnapshot).loopVar)}</span><span className="ov-loop-node-eq">=</span><span>{String((activeLoop || pinnedSnapshot).loopVarValue)}</span></div>
                        ) : (
                          <div className="ov-loop-node-text small">{(activeLoop || pinnedSnapshot).condition}</div>
                        )}
                      </div>
                    </div>
                    <div className="ov-loop-badge">LAP {(activeLoop || pinnedSnapshot).iteration}</div>
                    {(activeLoop || pinnedSnapshot).blockType === 'while' && (activeLoop || pinnedSnapshot).conditionResult != null && (
                      <div className={'ov-loop-tag' + ((activeLoop || pinnedSnapshot).conditionResult ? ' cont' : ' exit')}>{(activeLoop || pinnedSnapshot).conditionResult ? '↻ CONTINUE' : '✕ EXIT'}</div>
                    )}
                  </motion.div>
                )}

                {/* Live animation locations are CSS-slot based and intentionally do not use Framer's layout animation. */}
                {activeOp && pinnedSlot !== 'op' && (
                  <motion.div ref={coreRef} data-connector-target="op"
                    onClick={(e) => { e.stopPropagation(); pinSlot('op', activeOp); }}
                    style={centerSlotKey === 'op' ? undefined : sideSlotStyle('op')}
                    className={
                      'ov-core show'
                      + (samplesOpen ? ' panel-open' : '')
                      + (centerSlotKey === 'op' ? '' : ' side')
                      + (pinnedSlot === 'op' ? ' pinned live-hidden-for-pin' : '')
                    }>
                    <span className="ov-core-symbol">{OP_SYMBOLS[activeOp.operator]}</span>
                  </motion.div>
                )}

                {(activeCondition || conditionPreview) && (activeCondition || conditionPreview).blockType !== 'else' && pinnedSlot !== 'condition' && (
                  <motion.div data-connector-target="condition-wrap"
                    onClick={(e) => { e.stopPropagation(); pinSlot('condition', activeCondition || conditionPreview); }}
                    style={centerSlotKey === 'condition' ? undefined : sideSlotStyle('condition')}
                    className={
                      'ov-diamond-wrap'
                      + (samplesOpen ? ' panel-open' : '')
                      + (centerSlotKey === 'condition' ? '' : ' side')
                      + (pinnedSlot === 'condition' ? ' pinned live-hidden-for-pin' : '')
                      + (!activeCondition && conditionPreview ? ' preview' : '')
                      + ((activeCondition || conditionPreview).blockType === 'match' ? ' switch' : '')
                    }>
                    {(activeCondition || conditionPreview).blockType === 'match' ? (
                      <SwitchFlow cond={activeCondition || conditionPreview} pillRef={diamondRef} />
                    ) : (
                    <>
                    <div ref={diamondRef} data-connector-target="condition" className={
                      'ov-diamond' + ((activeCondition || conditionPreview).resolved ? ((activeCondition || conditionPreview).result ? ' true' : ' false') : '')
                    }>
                      <div className="ov-diamond-kind">{(activeCondition || conditionPreview).blockType}</div>
                      <div className="ov-diamond-shape" />
                      <div className="ov-diamond-label">{(activeCondition || conditionPreview).text}</div>
                    </div>
                    <div className="ov-branch-row">
                      <div className={
                        'ov-branch-tag true' + ((activeCondition || conditionPreview).resolved && (activeCondition || conditionPreview).result ? ' taken' : '')
                      }>TRUE</div>
                      <div className={
                        'ov-branch-tag false' + ((activeCondition || conditionPreview).resolved && !(activeCondition || conditionPreview).result ? ' taken' : '')
                      }>FALSE</div>
                    </div>
                    </>
                    )}
                  </motion.div>
                )}

                {(activeCondition || conditionPreview) && (activeCondition || conditionPreview).blockType === 'else' && pinnedSlot !== 'condition' && (
                  <motion.div data-connector-target="condition-wrap"
                    onClick={(e) => { e.stopPropagation(); pinSlot('condition', activeCondition || conditionPreview); }}
                    style={centerSlotKey === 'condition' ? undefined : sideSlotStyle('condition')}
                    className={
                      'ov-diamond-wrap'
                      + (samplesOpen ? ' panel-open' : '')
                      + (centerSlotKey === 'condition' ? '' : ' side')
                      + (pinnedSlot === 'condition' ? ' pinned live-hidden-for-pin' : '')
                      + (!activeCondition && conditionPreview ? ' preview' : '')
                    }>
                    <div ref={diamondRef} data-connector-target="condition" className="ov-branch-tag true taken ov-branch-tag-solo">ELSE ↳ FALLBACK</div>
                  </motion.div>
                )}

                <AnimatePresence custom={loopFastExit}>
                {(activeLoop || loopPreview) && pinnedSlot !== 'loop' && (
                  <motion.div
                    key="loop-wrap"
                    custom={loopFastExit}
                    variants={{
                      leave: (fast) => ({ opacity: 0, transition: { duration: fast === 'instant' ? 0 : fast ? 0.15 : scaleSec(0.35), ease: 'easeOut', type: 'tween' } }),
                    }}
                    initial={{ opacity: 0 }}
                    animate={{ opacity: 1 }}
                    exit="leave"
                    transition={{ duration: scaleSec(0.24), ease: [0.16, 1, 0.3, 1], type: 'tween' }}
                    onClick={(e) => { e.stopPropagation(); pinSlot('loop', activeLoop || loopPreview); }}
                    style={centerSlotKey === 'loop' ? undefined : sideSlotStyle('loop')}
                    className={
                      (samplesOpen ? 'ov-loop-wrap panel-open' : 'ov-loop-wrap')
                      + (centerSlotKey === 'loop' ? '' : ' side')
                      + (pinnedSlot === 'loop' ? ' pinned live-hidden-for-pin' : '')
                      + (!activeLoop && loopPreview ? ' preview' : '')
                    }>
                    <div className="ov-loop-stage">
                      <svg className="ov-loop-track-svg" viewBox="0 0 142 92">
                        <path className="ov-loop-track-path" d="M71,10 A62,36 0 1,1 70.98,10" />
                        {(activeLoop || loopPreview) && (
                          <circle
                            cx="71"
                            cy="10"
                            r="3.8"
                            key={activeLoop?.pulseKey ?? 'loop-resting-ball'}
                            className={'ov-loop-pulse-dot' + (activeLoop?.exit ? ' exit' : '')}
                          >
                            {activeLoop?.pulseActive && (
                              <animateMotion
                                ref={loopDotAnimRef}
                                dur={`${scaleMs(LOOP_PULSE_MS) / 1000}s`}
                                fill="freeze"
                                path="M0,0 A62,36 0 1,1 -0.02,0"
                              />
                            )}
                          </circle>
                        )}
                      </svg>
                      <span className="ov-loop-return-arrow">↺</span>
                      <div ref={loopNodeRef} data-connector-target="loop" className={
                        'ov-loop-node'
                        + ' ' + (activeLoop || loopPreview).blockType
                        + ((activeLoop || loopPreview).blockType === 'while' && (activeLoop || loopPreview).conditionResult != null
                          ? ((activeLoop || loopPreview).conditionResult ? ' true' : ' false') : '')
                        + (activeLoop && activeLoop.exit ? ' exit' : '')
                      }>
                        <div className="ov-loop-heading">{(activeLoop || loopPreview).blockType}</div>
                        {(activeLoop || loopPreview).blockType === 'for' ? (
                          <div className="ov-loop-node-text">
                            <span className="ov-loop-node-var">{dispName((activeLoop || loopPreview).loopVar)}</span>
                            <span className="ov-loop-node-eq">=</span>
                            <span>{String((activeLoop || loopPreview).loopVarValue)}</span>
                          </div>
                        ) : (
                          <div className="ov-loop-node-text small">{(activeLoop || loopPreview).condition}</div>
                        )}
                      </div>
                    </div>
                    <div className="ov-loop-badge">{activeLoop ? `LAP ${activeLoop.iteration}` : 'READY'}</div>
                    {(activeLoop || loopPreview).blockType === 'while' && (activeLoop || loopPreview).conditionResult != null && (
                      <div className={'ov-loop-tag' + ((activeLoop || loopPreview).conditionResult ? ' cont' : ' exit')}>
                        {(activeLoop || loopPreview).conditionResult ? '↻ CONTINUE' : '✕ EXIT'}
                      </div>
                    )}
                  </motion.div>
                )}
                </AnimatePresence>

                <div className={'ov-spawn-anchor' + (samplesOpen ? ' panel-open' : '') + (pinnedSlot === 'variable' ? ' below-pinned-var' : pinnedSlot === 'loop' ? ' below-pinned-loop' : '')}>
                  <AnimatePresence>
                    {spawningVar && (
                      <motion.div key="spawn-cell" ref={spawnCellRef} layoutId={`varbox-${spawningVar.name}`} layout="position"
                        className="ov-varbox ov-spawn-cell"
                        initial={{ opacity: 0, scale: 1.15 }}
                        animate={{ opacity: 1, scale: 1.4, transition: { duration: scaleSec(0.2), ease: 'easeOut', type: 'tween' } }}
                        exit={{ opacity: 0, scale: 1, transition: { duration: scaleSec(FLY_MS), ease: [0.22, 0.78, 0.36, 1], type: 'tween' } }}
                        transition={{ layout: { duration: scaleSec(FLY_MS), ease: [0.22, 0.78, 0.36, 1], type: 'tween' } }}>
                        <div className="ov-varbox-name">{dispNameScoped(spawningVar.name)}</div>
                        <div className="ov-varbox-val-static">{String(spawningVar.value)}</div>
                      </motion.div>
                    )}
                  </AnimatePresence>
                </div>

              </motion.div>
              </div>

              {/* CS-1 (layout pass): Call Stack renders as a narrow secondary pane INSIDE
                  ov-viz-stage-row (a flex row) — a sibling of .ov-viz-clip, same pattern as
                  the stage row. It sits BESIDE the animation, never on top of it: the
                  animation clip keeps flex:1 and simply shares the row's width with this pane,
                  so opening/closing it only resizes the row split — it never unmounts, pauses,
                  or restarts the animation/canvas.
                  CS-2 (live tracking): body now renders `activeCallStack` directly — the SAME
                  state that already drives call-frame push/pop bookkeeping (see call_event
                  handling above). Outermost frame first, each nested call indented one level
                  further underneath its caller (matches the calculate()/process()/add() example),
                  and the LAST frame in the array (innermost — the function currently executing)
                  gets `.current` so it's visually highlighted. Push/pop of this array already
                  happens live as 'call'/'return'/'call+return' entries stream in, and it's
                  cleared on execution reset — so this pane just reflects that state, no new
                  tracking logic needed. */}
              {vizTab === 'callstack' && hasFunction && (
                <div className="ov-callstack-sidepane">
                  <div className="ov-callstack-sidepane-title-row">
                    <div className="ov-callstack-sidepane-title">
                      {/* CS-4.1 / CS-4.2: the live-update indicator now lives on the CALL STACK
                          TAB itself (see ov-viz-tabs above) so it's visible even while this
                          sidepane is closed — not duplicated here to avoid two dots blinking
                          for the same event. */}
                      {/* CS-5.3 / CS-7.1: title reflects which mode the pane is actually in — once
                          a finished run has a recording to show, the title says so (and, so the
                          distinction isn't carried by wording alone, the whole pane's accent color
                          and border switch from the live teal to a steady violet — see
                          `.recorded-mode` / `.ov-callstack-sidepane-title.recorded` below), since
                          the list below is now a static replay of the whole flow rather than a
                          live view of what's currently executing. */}
                      CALL STACK
                    </div>
                    <button type="button" className="ov-pane-reset" title="Clear only the call stack (animation panel is kept)"
                      style={{ margin: 0, alignSelf: 'center', padding: '2px 8px', border: '1px solid #000', borderRadius: 4, fontSize: 11 }}
                      disabled={visibleCallEntries.length === 0}
                      onClick={handleCallStackClear}>✕ Clear</button>
                  </div>
                  {replayNotice && <div className="ov-callstack-empty" style={{ color: '#ffb454' }}>{replayNotice}</div>}
                  {visibleCallEntries.length === 0 ? (
                    <div className="ov-callstack-empty">No function executing</div>
                  ) : (
                    <div className="ov-callstack-list ov-callstack-recorded-list">
                      {visibleCallEntries.map(({ rec, i }) => {
                        const isSelected = i === highlightedRecordedIdx;
                        const isExecuting = i === activeRecordedIdx;
                        // Abhi stack pe hai toh live frame se, warna captured snapshot se args/return.
                        const liveFrame = callFrameStack.find((f) => f.id === rec.id);
                        const rows = (liveFrame ? liveFrame.rows : rec.rows) || [];
                        const hasRet = liveFrame ? liveFrame.hasReturn : rec.hasReturn;
                        const retVal = liveFrame ? liveFrame.returnValue : rec.returnValue;
                        const argsText = rows.map((r) => `${r.param}=${fmtCallValue(r.paramValue)}`).join(', ');
                        return (
                          <div
                            key={rec.id ?? `rec-${rec.order}`}
                            ref={(el) => { recordedListItemRefs.current[i] = el; }}
                            role="button"
                            tabIndex={0}
                            className={['ov-callstack-frame', 'recorded', isExecuting ? 'current' : '', isSelected ? 'selected' : '', closedFrameIds.has(rec.id) ? 'window-closed' : '', isSwitchLocked && !isExecuting ? 'switch-locked' : '']
                              .filter(Boolean).join(' ')}
                            onClick={() => handleCallStackEntryClick(rec, i)}
                            onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); handleCallStackEntryClick(rec, i); } }}
                          >
                            <span className="ov-callstack-depth">{rec.order}</span>
                            <span className="ov-callstack-name">{rec.name ?? '?'}()</span>
                            {argsText && <span className="ov-callstack-args">{argsText}</span>}
                            {hasRet && <span className="ov-callstack-args">{'\u2192'} {fmtCallValue(retVal)}</span>}
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              )}

              </div>

              {/* menu ab ov-viz-clip ke BAHAR, seedha ov-viz-pane ka child hai — pehle canvas-wrap
                  (jo pan/zoom transform leta hai) ke andar tha, isliye viz-clip ka overflow:hidden
                  ise clip kar deta tha jab terminal dock khulne se available height kam ho jaati
                  thi (isi wajah se options "gayab"/"terminal ke peeche" dikhte the — asli issue
                  z-index nahi, clipping thi). Ab yeh apni khud ki, un-clipped absolute position
                  layer pe hai, pan/zoom se bhi independent. */}
              <AnimatePresence>
                {samplesOpen && (
                  <motion.div className="ov-samples-panel" ref={samplesPanelRef}
                    initial={{ opacity: 0, y: -8, scale: 0.96 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: -8, scale: 0.96 }}
                    transition={{ duration: scaleSec(0.2), ease: 'easeOut' }}>
                    {activeSampleGroup ? (
                      <>
                        <button className="ov-sample-chip ov-sample-back" onClick={() => setActiveSampleGroup(null)}>
                          ← {activeSampleGroup}
                        </button>
                        {sampleGroups.find((g) => g.label === activeSampleGroup)?.items.map(([label, snippet]) => (
                          <button key={label}
                            className={code === snippet ? 'ov-sample-chip active' : 'ov-sample-chip'}
                            onClick={() => handleSampleClick(snippet)}>
                            {label}
                          </button>
                        ))}
                      </>
                    ) : (
                      <>
                        <div className="ov-samples-panel-title">Sample Source Code</div>
                        {sampleGroups.map((group) => {
                          // group ka apna "active" state — agar current code is group ke andar ke
                          // kisi item se match karta hai (ya group hi seedha snippet hai), toh highlight karo
                          const isActive = group.items
                            ? group.items.some(([, snippet]) => snippet === code)
                            : group.snippet === code;
                          return (
                            <button key={group.label}
                              className={isActive ? 'ov-sample-chip active' : 'ov-sample-chip'}
                              onClick={() => (group.items ? setActiveSampleGroup(group.label) : handleSampleClick(group.snippet))}>
                              {group.label}{group.items ? ' ›' : ''}
                            </button>
                          );
                        })}
                      </>
                    )}
                  </motion.div>
                )}
              </AnimatePresence>

              <AnimatePresence>
                {notesOpen && (
                  <motion.div className="ov-samples-panel ov-notes-panel" ref={notesPanelRef}
                    onMouseDown={(e) => e.stopPropagation()}
                    initial={{ opacity: 0, y: -8, scale: 0.96 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: -8, scale: 0.96 }}
                    transition={{ duration: scaleSec(0.2), ease: 'easeOut' }}>
                    <div className="ov-samples-panel-title">Info</div>
                    {USER_NOTES.map((n) => (
                      <div key={n.id} className="ov-note">
                        <div className="ov-note-head">
                          <span className="ov-note-title">{n.title}</span>
                          <span className="ov-note-date">{n.date}</span>
                        </div>
                        <div className="ov-note-body">{n.text}</div>
                      </div>
                    ))}
                  </motion.div>
                )}
              </AnimatePresence>

              {/* terminal ab VS Code jaisa manually-resizable dock hai — canvas ke just neeche docked.
                  Height sirf user ke top-edge drag se badalti hai (terminalHeight state), koi content-based
                  auto expand/collapse nahi. "Terminal" toolbar button poora show/hide karta hai. */}
              {terminalVisible && (
                <div className="ov-terminal-dock" style={{ height: terminalHeight, opacity: resetFade ? 0 : 1, transition: resetFade ? 'opacity .15s ease-out' : 'none' }}>
                  <div
                    className={terminalDragging ? 'ov-terminal-resize-handle dragging' : 'ov-terminal-resize-handle'}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      setTerminalDragging(true);
                      const startY = e.clientY;
                      const startH = terminalHeightRef.current;
                      const prevUserSelect = document.body.style.userSelect;
                      document.body.style.userSelect = 'none';
                      const onMove = (ev) => {
                        const delta = startY - ev.clientY; // ऊपर drag karo toh height badhe
                        const next = Math.min(TERMINAL_MAX_H, Math.max(TERMINAL_MIN_H, startH + delta));
                        terminalHeightRef.current = next;
                        setTerminalHeight(next);
                      };
                      const onUp = () => {
                        setTerminalDragging(false);
                        document.body.style.userSelect = prevUserSelect;
                        window.removeEventListener('mousemove', onMove);
                        window.removeEventListener('mouseup', onUp);
                      };
                      window.addEventListener('mousemove', onMove);
                      window.addEventListener('mouseup', onUp);
                    }}
                  />
                  <motion.div key="terminal" className="ov-terminal-card"
                    initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ duration: scaleSec(0.4), ease: 'easeOut' }}>
                    <i className="corner tl" /><i className="corner tr" /><i className="corner bl" /><i className="corner br" />
                    <div className="ov-terminal-head">
                      <span>TERMINAL — stdout</span>
                      <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
                        <span className="ov-terminal-live"><i className="dot" />LIVE</span>
                        <button className={terminalAutoScroll ? 'ov-terminal-auto on' : 'ov-terminal-auto'}
                                title={terminalAutoScroll ? 'Auto-scroll is ON. The terminal scrolls down when new output appears' : 'Auto-scroll is OFF. Click to turn it on'}
                                onClick={() => setTerminalAutoScroll((v) => !v)}>⇩ Auto{terminalAutoScroll ? ' · On' : ''}</button>
                        <button className="ov-terminal-auto" title="Clear terminal output (editor and animation panel are kept)"
                                disabled={consoleLines.length === 0} onClick={handleTerminalClear}>⌫ Clear</button>
                        <button className="ov-terminal-back" title="Hide terminal" onClick={() => setTerminalVisible(false)}>✕</button>
                      </div>
                    </div>
                    <div className="ov-terminal-bodywrap">
                      {terminalPeek && (
                        <button ref={terminalPeekRef} className="ov-terminal-peek"
                                title="Go to this output line"
                                onClick={() => { scrollTerminalToRow(terminalPeek.row); clearTerminalPeek(); }}>
                          <span className="arrow">↑</span>
                          <span className="txt">{'> '}{terminalPeek.text}</span>
                          <span className="badge">#{terminalPeek.row + 1}</span>
                        </button>
                      )}
                      <div className="ov-terminal-body" ref={terminalBodyRef} onScroll={syncTerminalScroll}>
                        {consoleLines.map((l, i) => (
                          <div key={i} className="ov-terminal-row">
                            <span className="prompt">{'>'}</span> {l}
                          </div>
                        ))}
                        <div className="ov-terminal-cursor" ref={terminalMarkerRef} />
                      </div>
                      {!terminalLatestVisible && consoleLines.length > 0 && (
                        <button ref={terminalLatestRef} className={terminalUnseen > 0 ? 'ov-terminal-latest fresh' : 'ov-terminal-latest'}
                                title="Go to the latest output"
                                onClick={() => scrollTerminalToLatest(true)}>
                          <span className="arrow">↓</span>
                          <span className="txt">{'> '}{consoleLines[consoleLines.length - 1]}</span>
                          {terminalUnseen > 0 && <span className="badge">{terminalUnseen} new</span>}
                        </button>
                      )}
                    </div>
                  </motion.div>
                </div>
              )}
            </div>
          </div>
        </div>
      </div>

      <svg className="ov-flow-svg" ref={svgFixedRef}
           style={{ opacity: fadeMode ? 0 : 1, transition: fadeDur ? `opacity ${fadeDur}s ease-out` : 'none' }} />
    </div>
  );
}

/* ============================================================
   GLOBAL CSS — sphere-reference ka palette + chrome, hubahu
   ============================================================ */
const CSS = `
:root{
  --page-bg:#04070a; --cyan:#5be9ff; --amber:#ffb454; --muted:#697b86;
  --vsc-bg:#1e1e1e; --vsc-sidebar:#252526; --vsc-activitybar:#333333;
  --vsc-titlebar:#3c3c3c; --vsc-tab-active:#1e1e1e; --vsc-tab-inactive:#2d2d2d;
  --vsc-border:#2b2b2b; --vsc-linegutter:#858585; --vsc-text:#d4d4d4;
  --k-kw:#569cd6; --k-fn:#dcdcaa; --k-num:#b5cea8; --k-var:#9cdcfe; --k-punc:#d4d4d4;
}
*{box-sizing:border-box;}
html,body{margin:0;height:100%;width:100%;background:var(--page-bg);display:block !important;place-items:unset !important;min-width:0 !important;}
#root,#app{max-width:none !important;width:100%;height:100%;margin:0 !important;padding:0 !important;text-align:initial;}
.ov-page{font-family:'SFMono-Regular','Consolas','Liberation Mono',Menlo,monospace;color:var(--vsc-text);
  width:100%;height:100vh;display:flex;flex-direction:column;padding:12px 16px;gap:12px;overflow:hidden;
  background:radial-gradient(1100px 650px at 20% 10%, rgba(91,233,255,.05), transparent 60%), var(--page-bg);}

.ov-eyebrow-row{display:flex;align-items:center;justify-content:space-between;padding:0 4px;flex-wrap:wrap;gap:10px;}
.ov-eyebrow{font-size:11px;letter-spacing:.22em;color:var(--cyan);text-transform:uppercase;display:flex;align-items:center;gap:10px;}
.ov-eyebrow::before{content:'';width:7px;height:7px;border-radius:50%;background:var(--cyan);box-shadow:0 0 8px var(--cyan),0 0 16px var(--cyan);animation:ovpulse calc(1.8s / var(--sv)) ease-in-out infinite;}
@keyframes ovpulse{0%,100%{opacity:1;}50%{opacity:.35;}}
.ov-toolbar{display:flex;gap:8px;flex-wrap:wrap;}
.ov-pane-reset{align-self:stretch;flex:none;margin:0 -14px 0 0;padding:0 14px;background:transparent;border:none;border-left:1px solid #000;
  border-radius:0;color:#8a8a8a;font:inherit;font-size:11px;cursor:pointer;white-space:nowrap;transition:background .15s,color .15s;}
.ov-pane-actions{display:flex;align-self:stretch;flex:none;margin:0 -14px 0 auto;}
.ov-pane-actions .ov-pane-reset{margin:0;}
.ov-pane-reset:hover:not(:disabled){background:rgba(255,255,255,.06);color:#eafcff;}
.ov-pane-reset:disabled{opacity:.4;cursor:default;}
.ov-settings-wrap{position:relative;display:flex;}
.ov-settings-panel{position:absolute;top:calc(100% + 8px);right:0;z-index:50;width:250px;padding:10px 12px;border-radius:10px;
  background:rgba(12,18,22,.96);border:1px solid rgba(91,233,255,.35);
  box-shadow:0 12px 40px rgba(0,0,0,.5),0 0 24px rgba(91,233,255,.08);backdrop-filter:blur(6px);}
.ov-settings-title{font-size:9.5px;letter-spacing:.1em;color:#67818d;text-transform:uppercase;margin-bottom:8px;}
.ov-settings-row{display:flex;align-items:center;justify-content:space-between;gap:12px;cursor:pointer;padding:9px 0;}
.ov-settings-row + .ov-settings-row{border-top:1px solid rgba(156,220,254,.12);}
.ov-settings-row:last-child{padding-bottom:2px;}
.ov-settings-label{position:relative;padding-left:14px;font-size:11.5px;color:#9cdcfe;line-height:1.45;}
.ov-settings-label::before{content:'';position:absolute;left:0;top:.55em;width:5px;height:5px;border-radius:50%;background:#5eead4;box-shadow:0 0 6px rgba(94,234,212,.5);}
.ov-switch{appearance:none;-webkit-appearance:none;flex:none;width:34px;height:18px;border-radius:9px;background:#1b232b;
  border:1px solid #2a3240;position:relative;cursor:pointer;transition:background .2s,border-color .2s;margin:0;}
.ov-switch::after{content:'';position:absolute;top:2px;left:2px;width:12px;height:12px;border-radius:50%;background:#67818d;
  transition:transform .2s,background .2s;}
.ov-switch:checked{background:rgba(91,233,255,.18);border-color:var(--cyan);}
.ov-switch:checked::after{transform:translateX(16px);background:var(--cyan);}
.ov-speed-ctrl{display:flex;align-items:center;gap:8px;padding:0 12px;border-radius:8px;min-width:255px;
  border:1.5px solid rgba(91,233,255,.3);background:rgba(12,18,22,.6);}
.ov-speed-mode-btn{background:transparent;border:1px solid rgba(91,233,255,.35);color:#8fa3ac;
  font-size:10px;letter-spacing:.06em;text-transform:uppercase;padding:3px 8px;border-radius:6px;
  cursor:pointer;transition:background .2s,color .2s,box-shadow .2s;white-space:nowrap;}
.ov-speed-mode-btn:hover{background:rgba(91,233,255,.1);}
.ov-speed-mode-btn.active{color:var(--cyan);border-color:var(--cyan);box-shadow:0 0 10px rgba(91,233,255,.35);}
.ov-speed-lbl{font-size:11px;letter-spacing:.08em;color:#8fa3ac;text-transform:uppercase;white-space:nowrap;}
.ov-speed-slider{width:90px;accent-color:var(--cyan);cursor:pointer;}
.ov-speed-slider.small{width:70px;}
.ov-speed-val{font-size:12px;font-weight:600;color:var(--cyan);text-shadow:0 0 8px rgba(91,233,255,.5);
  width:38px;text-align:right;display:inline-block;}
.ov-scope-speed-panel{display:flex;align-items:center;gap:14px;flex-wrap:wrap;margin-top:8px;
  padding:8px 12px;border-radius:8px;border:1.5px dashed rgba(91,233,255,.25);background:rgba(12,18,22,.4);}
.ov-scope-speed-panel-lbl{font-size:10px;letter-spacing:.1em;color:#67818d;text-transform:uppercase;white-space:nowrap;}
.ov-scope-speed-row{display:flex;align-items:center;gap:6px;}
.ov-scope-speed-tag{font-size:11px;padding:2px 8px;border-radius:20px;white-space:nowrap;
  border:1px solid rgba(255,255,255,.14);color:#c8d6db;background:rgba(12,18,22,.7);max-width:160px;
  overflow:hidden;text-overflow:ellipsis;}
.ov-scope-speed-tag.loop{border-color:#ffa94d;color:#ffa94d;}
.ov-scope-speed-tag.condition{border-color:#3affc0;color:#3affc0;}
.ov-scope-speed-reset{background:transparent;border:none;color:#67818d;cursor:pointer;font-size:11px;
  padding:2px 4px;line-height:1;}
.ov-scope-speed-reset:hover{color:#ff4a6a;}
.ov-btn{background:#12181e;color:#9cdcfe;border:1px solid #2a3240;border-radius:6px;padding:5px 11px;font-size:11.5px;font-family:inherit;cursor:pointer;}
.ov-btn:hover{border-color:var(--cyan);color:#eafcff;box-shadow:0 0 10px rgba(91,233,255,.25);}
.ov-btn.active{border-color:var(--cyan);color:#eafcff;background:rgba(91,233,255,.12);}
.ov-btn-primary{background:rgba(91,233,255,.12);color:#eafcff;border-color:var(--cyan);}
.ov-btn-disabled{opacity:.45;cursor:default;}
.ov-btn-disabled:hover{border-color:#2a3240;color:#9cdcfe;box-shadow:none;}
.ov-btn-disabled.active:hover{border-color:var(--cyan);color:#eafcff;box-shadow:0 0 10px rgba(91,233,255,.25);}

.ov-samples-panel{position:absolute;top:52px;right:26px;z-index:10;display:flex;flex-direction:column;gap:6px;
  padding:10px;border-radius:10px;background:rgba(12,18,22,.92);border:1px solid rgba(91,233,255,.35);
  box-shadow:0 12px 40px rgba(0,0,0,.5),0 0 24px rgba(91,233,255,.08);backdrop-filter:blur(6px);min-width:168px;
  transition:top .25s ease;}
.ov-samples-panel.shifted{top:72px;}
.ov-samples-panel-title{font-size:9.5px;letter-spacing:.1em;color:#67818d;text-transform:uppercase;margin-bottom:2px;padding:0 2px;}
.ov-sample-chip{background:#12181e;color:#9cdcfe;border:1px solid #2a3240;border-radius:6px;padding:6px 10px;
  font-size:11.5px;font-family:inherit;cursor:pointer;text-align:left;transition:border-color .2s,color .2s,box-shadow .2s;}
.ov-sample-chip:hover{border-color:var(--cyan);color:#eafcff;}
.ov-sample-chip.active{border-color:var(--cyan);color:#eafcff;background:rgba(91,233,255,.12);box-shadow:0 0 12px rgba(91,233,255,.25);}
.ov-sample-back{color:#67818d;margin-bottom:4px;font-size:10px;letter-spacing:.06em;text-transform:uppercase;}
.ov-sample-back:hover{color:#eafcff;}
.ov-notes-panel{width:300px;max-height:60%;overflow-y:auto;gap:10px;}
.ov-note{padding:8px 10px;border:1px solid #2a3240;border-radius:6px;background:#12181e;}
.ov-note-head{display:flex;justify-content:space-between;align-items:baseline;gap:8px;margin-bottom:4px;}
.ov-note-title{color:#fff;font-size:12px;font-weight:600;white-space:nowrap;}
.ov-note-date{color:#67818d;font-size:10px;white-space:nowrap;}
.ov-note-body{color:#9cdcfe;font-size:11.5px;line-height:1.5;white-space:pre-wrap;}
.ov-btn-dot{display:inline-block;width:7px;height:7px;border-radius:50%;margin-left:6px;vertical-align:middle;background:#ff8fd0;box-shadow:0 0 8px #ff8fd0;}

.ov-window{position:relative;flex:1;display:flex;flex-direction:column;background:var(--vsc-bg);border:1px solid #000;border-radius:8px;overflow:hidden;box-shadow:0 30px 80px -20px rgba(0,0,0,.7),0 0 0 1px rgba(91,233,255,.06);min-height:0;}
.ov-titlebar{height:34px;flex:0 0 34px;background:var(--vsc-titlebar);display:flex;align-items:center;padding:0 12px;gap:14px;border-bottom:1px solid #000;}
.ov-traffic{display:flex;gap:7px;}
.ov-traffic i{width:11px;height:11px;border-radius:50%;display:block;}
.ov-wintitle{flex:1;text-align:center;font-size:12px;color:#c9c9c9;letter-spacing:.02em;}

.ov-tabbar{height:34px;flex:0 0 34px;background:var(--vsc-sidebar);display:flex;border-bottom:1px solid #000;}
.ov-tab{display:flex;align-items:center;gap:8px;padding:0 14px;font-size:12.5px;color:#9d9d9d;background:var(--vsc-tab-inactive);border-right:1px solid #1a1a1a;}
.ov-tab.active{background:var(--vsc-tab-active);color:#fff;box-shadow:inset 0 -2px 0 var(--cyan);}
.ov-dot{width:6px;height:6px;border-radius:50%;background:#4ec9b0;}
.ov-dot.js{background:#e8c15c;}

.ov-winbody{flex:1;display:flex;min-height:0;}
.ov-activitybar{width:42px;flex:0 0 42px;background:var(--vsc-activitybar);display:flex;flex-direction:column;align-items:center;padding-top:12px;gap:22px;border-right:1px solid #000;}
.ov-ic{width:32px;height:32px;display:flex;align-items:center;justify-content:center;border-radius:7px;opacity:.55;cursor:pointer;transition:opacity .15s ease,background .15s ease;}
.ov-ic:hover{opacity:.85;}
.ov-ic.on{opacity:1;background:rgba(91,233,255,.14);}
.ov-ic svg{width:20px;height:20px;fill:none;stroke:#d7d7d7;stroke-width:1.4;pointer-events:none;}

.ov-sidebar{width:156px;flex:0 0 156px;background:var(--vsc-sidebar);border-right:1px solid #000;padding:12px 0;font-size:12px;color:#bdbdbd;}
.ov-sb-hdr{padding:0 16px 8px;font-size:10.5px;letter-spacing:.1em;color:#8a8a8a;}
.ov-tree-item{padding:4px 16px 4px 24px;white-space:nowrap;color:#c7c7c7;}
.ov-tree-item.folder{padding-left:10px;color:#e3e3e3;}
.ov-tree-item.active{background:#37373d;color:#fff;box-shadow:inset 2px 0 0 var(--cyan);}

.ov-editor-area{flex:1;display:flex;min-width:0;position:relative;}
.ov-code-pane{flex:1 1 42%;min-width:0;display:flex;flex-direction:column;border-right:1px solid #000;background:#1e1e1e;}
.ov-viz-pane{flex:1 1 58%;min-width:0;display:flex;flex-direction:column;background:#0c1116;position:relative;}
/* right-click-hold-drag pan ke dauraan (Unity/Blender jaisa) cursor ko grabbing dikhate hain */
.ov-code-pane.panning,.ov-viz-pane.panning{cursor:grabbing;}
.ov-breadcrumb,.ov-viz-breadcrumb{height:26px;flex:0 0 26px;display:flex;align-items:center;padding:0 14px;font-size:11px;color:#8a8a8a;background:#1e1e1e;border-bottom:1px solid #000;gap:6px;justify-content:space-between;}
.ov-sep{color:#5a5a5a;} .ov-hi{color:#cfcfcf;}

.ov-code-scroll{height:100%;overflow:hidden;padding:10px 0;font-size:13px;line-height:1.9;position:relative;} /* overflow:hidden — koi scrollbar nahi; scroll sirf textarea karta hai */
.ov-code-lines{position:relative;left:0;top:0;} /* left/top JS se (textarea scroll offset ka negative) — z-index/transform jaan-boojh kar nahi */
/* zoom ke transform:scale() ko wrap karne wale clip container — inke bina scaled content apne
   panel ki boundary se bahar paint hota hai aur baaki UI (sidebar, doosra panel, terminal, etc.)
   ke upar overlap ho jaata hai. overflow:hidden yahan (ek UNSCALED ancestor pe) lagana zaroori hai —
   khud scaled element pe overflow:hidden lagane se uska apna paint clip nahi hota, sirf uske
   children clip hote hain us scaled box ke andar. */
.ov-code-clip{flex:1;min-height:0;overflow:hidden;position:relative;padding:6px 10px;}
.ov-viz-clip{flex:1;min-height:0;overflow:hidden;position:relative;padding:0;}
.ov-code-line{display:flex;white-space:pre;padding:0 14px;position:relative;}
.ov-code-line.active{background:linear-gradient(90deg,rgba(91,233,255,.10),transparent 70%);box-shadow:inset 3px 0 0 var(--cyan);}
/* Call Stack snapshot code-context: function ka poora range (teal band), def line (stronger), aakhri execution line (amber marker) */
.ov-code-line.snap-fn{background:linear-gradient(90deg,rgba(94,234,212,.07),transparent 75%);box-shadow:inset 3px 0 0 rgba(94,234,212,.35);}
.ov-code-line.snap-def{background:linear-gradient(90deg,rgba(94,234,212,.16),transparent 75%);box-shadow:inset 3px 0 0 #5eead4;}
.ov-code-line.snap-last{background:linear-gradient(90deg,rgba(255,193,94,.16),transparent 75%);box-shadow:inset 3px 0 0 #ffc15e;}
.ov-code-line.cursor-line{background:linear-gradient(90deg,rgba(255,255,255,.06),transparent 70%);box-shadow:inset 3px 0 0 rgba(255,255,255,.28);}
.ov-code-line.cursor-line.active{background:linear-gradient(90deg,rgba(91,233,255,.10),transparent 70%);box-shadow:inset 3px 0 0 var(--cyan);}
/* Call Stack se function select hone par jo line visualise ho rahi hai — normal live (cyan) aur function band (teal/amber) se alag violet */
.ov-code-line.active.snap-active,.ov-code-line.cursor-line.active.snap-active{background:linear-gradient(90deg,rgba(185,139,255,.28),transparent 75%);box-shadow:inset 3px 0 0 #b98bff;}
.ov-ln{width:36px;flex:0 0 36px;text-align:right;padding-right:14px;color:var(--vsc-linegutter);user-select:none;}
.ov-hazard-gutter{position:relative;z-index:5;width:40px;min-width:40px;flex:0 0 40px;display:inline-flex;gap:8px;align-items:center;justify-content:flex-start;margin:0 10px 0 6px;pointer-events:auto;}
.ov-hazard-icon{position:relative;z-index:5;display:inline-flex;align-items:center;justify-content:center;
  width:16px;height:16px;flex:0 0 16px;border:none;background:transparent;color:var(--icon-color);cursor:pointer;padding:0;pointer-events:auto;opacity:1;}
.ov-hazard-icon svg{display:block;}
.ov-hazard-popup{position:fixed;z-index:1000;box-sizing:border-box;width:208px;font-family:'SFMono-Regular','Consolas','Liberation Mono',Menlo,monospace;
  background:linear-gradient(160deg,rgba(24,38,44,.97),rgba(8,12,15,.98));border:1.5px solid;border-radius:8px;
  padding:8px 10px;box-shadow:0 4px 20px rgba(0,0,0,.5);white-space:normal;border-color:var(--hz-color);}
/* callout arrow — popup ke right edge se nikal ke seedha us error symbol ki taraf point karta hai */
.ov-hazard-popup::before{content:'';position:absolute;right:-6px;width:10px;height:10px;box-sizing:border-box;
  top:clamp(8px,calc(var(--arrow-y) - 5px),calc(100% - 18px));background:#0c1216;
  border-top:1.5px solid var(--hz-color);border-right:1.5px solid var(--hz-color);transform:rotate(45deg);}
/* jis symbol ka popup khula hai, uske charo taraf ring — dono ek saath jude hue dikhte hain */
.ov-hazard-icon.open::before{content:'';position:absolute;inset:-3px;border-radius:50%;border:1.5px solid var(--icon-color);
  box-shadow:0 0 8px var(--icon-color);pointer-events:none;}
.ov-hazard-popup-title{font-size:10.5px;letter-spacing:.1em;text-transform:uppercase;font-weight:700;margin-bottom:4px;}
.ov-hazard-popup-row{font-size:11.5px;color:#c7d1d6;line-height:1.5;padding:2px 0;}
/* CS-1: viz-pane header tabs (OUTPUT: Visualization / CALL STACK) — reuses the same
   active-indicator convention as .ov-tab.active (bottom cyan box-shadow) so it matches
   existing tab styling. */
.ov-viz-tabs{display:flex;align-items:center;gap:4px;height:100%;}
.ov-viz-tab{display:flex;align-items:center;gap:6px;height:100%;padding:0 10px;margin:0;font:inherit;font-size:11px;
  letter-spacing:.02em;color:#8a8a8a;background:transparent;border:none;cursor:pointer;transition:color .15s ease;}
.ov-viz-tab:hover{color:#c7d1d6;}
.ov-viz-tab.active{color:#fff;box-shadow:inset 0 -2px 0 var(--cyan);}
/* CS-7.1: while the pane behind this tab is showing a finished recording rather than the live
   stack, the tab's own underline switches from the "live" teal to the same steady violet used
   for the recorded pane/frame/list elsewhere, so the tab reads differently even before it's
   opened. */
.ov-viz-tab.active.recorded{box-shadow:inset 0 -2px 0 #b98bff;}
/* CS-1 (layout pass) / CS-2 (live data): CALL STACK tab panel. Renders as a narrow flex
   side-pane INSIDE ov-viz-stage-row (sibling of .ov-viz-clip), same sizing convention as
   the stage row — never an absolute overlay, so the animation underneath keeps its own space
   in the row instead of being covered. align-items/justify-content switched from
   center/center (CS-1's empty-placeholder centering) to stretch/flex-start now that the
   pane holds a real top-anchored, left-aligned list of frames. */
.ov-callstack-sidepane{position:relative;flex:0 0 200px;min-width:200px;max-width:280px;box-sizing:border-box;
  border-left:1px solid rgba(94,234,212,.25);background:linear-gradient(180deg,rgba(8,13,17,.92),rgba(10,16,20,.72));
  padding:12px 14px;display:flex;flex-direction:column;align-items:stretch;justify-content:flex-start;gap:10px;overflow:auto;}
/* CS-7.1: recorded flow gets its own steady violet wash on the whole pane — not just different
   text in the title — so a glance at the pane (before reading a single word) already tells the
   user they're looking at a finished, static recording rather than the live, teal-accented stack. */
.ov-callstack-sidepane.recorded-mode{border-left-color:rgba(185,139,255,.35);
  background:linear-gradient(180deg,rgba(15,10,22,.92),rgba(10,16,20,.72));}
.ov-callstack-sidepane-title{font-size:11px;letter-spacing:.14em;text-transform:uppercase;font-weight:700;color:#5eead4;
  display:flex;align-items:center;gap:7px;}
.ov-callstack-sidepane-title.recorded{color:#c9a8ff;}
/* CS-4.1: idle "this panel is live" pulse — a slow, subtle opacity breathe, only present while
   isAnimating is true (mounted conditionally in JSX, not just hidden via CSS, so it truly leaves
   the DOM once a visualization finishes/pauses for good instead of pulsing forever). */
.ov-callstack-live{position:relative;display:inline-flex;align-items:center;}
/* Inactive resting look: small, dim, static — no glow, no animation. The .active class (added
   only while isAnimating) layers the glow + infinite breathing pulse back on. Because the
   dim/glow/opacity values are plain CSS properties (not keyframe-only), the transition below
   smoothly eases between the two whenever .active is added or removed, instead of the dot
   cutting straight from mid-pulse to fully off. */
.ov-callstack-live-dot{position:relative;display:block;width:6px;height:6px;border-radius:50%;
  background:rgba(148,163,161,.55);box-shadow:0 0 0 rgba(94,234,212,0);opacity:.55;
  transition:background .4s ease,box-shadow .4s ease,opacity .4s ease;}
.ov-callstack-live-dot.active{background:#5eead4;box-shadow:0 0 6px rgba(94,234,212,.7);opacity:1;
  animation:ov-cs-live-pulse 1.4s ease-in-out infinite;}
@keyframes ov-cs-live-pulse{0%,100%{opacity:.4;}50%{opacity:1;}}
/* CS-7.1: recorded-flow counterpart to '.active' above — same dot, but violet and NOT pulsing.
   The stillness is deliberate: '.active' means "this is changing right now, live", so a recording
   (which by definition cannot change anymore) needs a visibly different, static treatment rather
   than just a different color on the same animated dot. */
.ov-callstack-live-dot.recorded{background:#b98bff;box-shadow:0 0 6px rgba(185,139,255,.7);opacity:1;
  animation:none;}
/* CS-4.2: sharp, one-shot ring flash layered on the same dot — remounted (fresh key prop) on
   every push/pop so it always restarts cleanly instead of blending into whatever pulse phase the
   idle CS-4.1 animation happens to be in. Bright + brief so a rapid burst of nested calls/returns
   still reads as a series of distinct blips rather than one smear. */
.ov-callstack-live-flash{position:absolute;inset:-5px;border-radius:50%;pointer-events:none;
  border:1.5px solid rgba(94,234,212,.9);opacity:0;animation:ov-cs-live-flash .5s ease-out;}
@keyframes ov-cs-live-flash{0%{opacity:.95;transform:scale(.35);}100%{opacity:0;transform:scale(2.1);}}
.ov-callstack-sidepane-title-row{display:flex;align-items:center;justify-content:space-between;gap:8px;}
/* CS-2: "nothing running" state — shown when activeCallStack is empty (before execution starts,
   or after it fully unwinds/resets). */
.ov-callstack-empty{font-size:11.5px;color:#5c6b70;font-style:italic;padding-top:4px;text-align:center;}
/* CS-2: live frame list — directly reflects activeCallStack, outermost frame first. Each
   nested call sits underneath its caller, indented one level further (via --fdepth, set
   inline per-frame from its array index), matching the calculate()/process()/add() nesting
   example. No motion here (instant push/pop) — same "connector/animation baad mein" note as
   the call_event bookkeeping above; this is purely a live reflection of that state. */
.ov-callstack-list{display:flex;flex-direction:column;gap:2px;}
.ov-callstack-frame{display:flex;align-items:center;gap:8px;font-size:12px;padding:5px 8px;color:#8a9aa0;
  padding-left:calc(8px + var(--fdepth, 0) * 14px);border-radius:6px;border:1px solid transparent;
  cursor:pointer;transition:background .15s ease,border-color .15s ease,color .15s ease;}
.ov-callstack-frame:hover{background:rgba(94,234,212,.07);color:#c7d1d6;}
/* CS-2: the currently-executing frame — always the LAST entry in activeCallStack (deepest/
   innermost call) — gets the highlighted treatment: filled pill, brighter text, teal glow. */
.ov-callstack-frame.current{background:rgba(94,234,212,.14);border-color:rgba(94,234,212,.55);
  color:#e8f4f2;box-shadow:0 0 12px rgba(94,234,212,.18);}
/* CS-3.2: user-clicked selection — distinct from current (which tracks live execution).
   Amber outline so it reads clearly even when it happens to coincide with current. */
.ov-callstack-frame.selected{border-color:rgba(255,193,94,.75);box-shadow:0 0 0 1px rgba(255,193,94,.35) inset;}
.ov-callstack-frame.selected .ov-callstack-depth{background:#ffc15e;color:#0c1116;}
.ov-callstack-frame.selected .ov-callstack-name{color:#ffe3b3;}
.ov-callstack-depth{flex:0 0 auto;width:16px;height:16px;border-radius:50%;display:inline-flex;align-items:center;justify-content:center;
  font-size:10px;font-weight:700;color:#0c1116;background:#3a4a4f;transition:background .15s ease;}
.ov-callstack-frame.current .ov-callstack-depth{background:#5eead4;}
.ov-callstack-name{font-weight:600;color:#c7d1d6;}
.ov-callstack-frame.current .ov-callstack-name{color:#e8f4f2;}
.ov-callstack-args{color:#67818d;font-size:11px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
/* CS-5.3: recorded-flow list — same base row styling as the live list, but a flat left-aligned
   sequence (no --fdepth indent, since these are "Nth call overall" entries, not a live nested
   stack) with a violet accent on hover/selection so it reads as a distinct, static replay mode
   rather than a continuation of the teal "currently executing" language used everywhere else. */
.ov-callstack-recorded-list .ov-callstack-frame.recorded{padding-left:8px;}
.ov-callstack-recorded-list .ov-callstack-frame.recorded:hover{background:rgba(185,139,255,.10);color:#e7dcff;}
.ov-callstack-recorded-list .ov-callstack-frame.recorded.selected{border-color:rgba(185,139,255,.75);
  box-shadow:0 0 0 1px rgba(185,139,255,.35) inset;}
.ov-callstack-recorded-list .ov-callstack-frame.recorded.selected .ov-callstack-depth{background:#b98bff;color:#0c1116;}
.ov-callstack-recorded-list .ov-callstack-frame.recorded.selected .ov-callstack-name{color:#e7dcff;}
.ov-code-text .fn{color:var(--k-fn);} .ov-code-text .num{color:var(--k-num);}
.ov-code-text .var{color:var(--k-var);} .ov-code-text .punc{color:var(--k-punc);}
.ov-anchor-dot{display:inline-block;width:6px;height:6px;border-radius:50%;background:var(--cyan);box-shadow:0 0 6px var(--cyan);margin-left:8px;align-self:center;opacity:0;}
.ov-anchor-dot.show{opacity:0;}
.ov-textarea{position:absolute;inset:0;z-index:1;width:100%;height:100%;background:transparent;color:transparent;caret-color:transparent;border:none;outline:none;resize:none;font:inherit;font-size:13px;line-height:1.9;padding:10px 14px 10px 106px;
  white-space:pre;overflow-wrap:normal;overflow:auto;}
/* THEMED SCROLLBARS — editor textarea, terminal body aur Notes panel (real scrollers). Slim, dark track, cyan thumb. */
/* SELECTION: textarea transparent text ke upar hai aur niche highlighted .ov-code-lines ka asli text. Browser ka DEFAULT
   ::selection selected glyphs ko (white) textarea ke apne text se dobara paint karta hai — niche wale coloured text ke upar,
   zara se offset ke saath => "double" / ghost text. Yahan selected text ko transparent rakhte hain (sirf halka highlight
   paint hota hai, text sirf niche wala ek hi layer ka dikhta hai). */
.ov-textarea::selection{background:rgba(70,120,200,.34);color:transparent !important;text-shadow:none !important;}
.ov-textarea::-moz-selection{background:rgba(70,120,200,.34);color:transparent !important;text-shadow:none !important;}
/* niche wali highlighted layer kabhi select na ho (Ctrl+A / drag se, textarea ke alawa) — warna doosra selection layer dikhta hai */
.ov-code-lines{user-select:none;-webkit-user-select:none;}
.ov-textarea,.ov-terminal-body,.ov-notes-panel{scrollbar-width:thin;scrollbar-color:rgba(91,233,255,.35) transparent;}
@supports selector(::-webkit-scrollbar){
  .ov-textarea,.ov-terminal-body,.ov-notes-panel{scrollbar-width:auto;scrollbar-color:auto;}
  .ov-textarea::-webkit-scrollbar,.ov-terminal-body::-webkit-scrollbar,.ov-notes-panel::-webkit-scrollbar{width:10px;height:10px;}
  .ov-textarea::-webkit-scrollbar-track,.ov-terminal-body::-webkit-scrollbar-track,.ov-notes-panel::-webkit-scrollbar-track{background:rgba(91,233,255,.03);}
  .ov-textarea::-webkit-scrollbar-thumb,.ov-terminal-body::-webkit-scrollbar-thumb,.ov-notes-panel::-webkit-scrollbar-thumb{background:rgba(91,233,255,.28);border-radius:8px;
    border:2px solid transparent;background-clip:padding-box;}
  .ov-textarea::-webkit-scrollbar-thumb:hover,.ov-terminal-body::-webkit-scrollbar-thumb:hover,.ov-notes-panel::-webkit-scrollbar-thumb:hover{background:rgba(91,233,255,.55);background-clip:padding-box;}
  .ov-textarea::-webkit-scrollbar-thumb:active,.ov-terminal-body::-webkit-scrollbar-thumb:active,.ov-notes-panel::-webkit-scrollbar-thumb:active{background:rgba(91,233,255,.8);background-clip:padding-box;}
  .ov-notes-panel::-webkit-scrollbar-track{margin:8px 0;}
  .ov-textarea::-webkit-scrollbar-corner,.ov-terminal-body::-webkit-scrollbar-corner,.ov-notes-panel::-webkit-scrollbar-corner{background:transparent;}
}
.ov-custom-caret{position:absolute;top:0;left:0;width:1.5px;background:var(--cyan);box-shadow:0 0 4px rgba(91,233,255,.7);
  pointer-events:none;z-index:2;animation:ovcursor 1s step-end infinite;will-change:transform;}

/* futuristic grid floor — ab ek alag, kabhi na-move-hone-wale-size layer pe hai (.ov-viz-grid),
   jiski sirf background-position pan ke saath shift hoti hai. Pehle yeh seedha .ov-canvas-wrap
   pe tha jo khud transform:translate+scale se move/zoom hota tha — us finite-size div ke bahar
   drag karte hi grid khatam ho jaata tha aur plain khaali background dikhta tha. Ab background-image
   ek CSS pattern hai jo apne aap infinitely tile hota hai, sirf uski position shift karni padti hai —
   isliye kitna bhi pan karo, grid kabhi khatam hi nahi hota (endless canvas jaisa feel). */
.ov-viz-grid{
  position:absolute;inset:0;pointer-events:none;
  background-color:#0c1116;
  background-image:
    linear-gradient(rgba(91,233,255,.08) 1px, transparent 1px),
    linear-gradient(90deg, rgba(91,233,255,.08) 1px, transparent 1px);
  background-size:34px 34px;
}
/* vignette jaan-boojh kar static rakha hai (pan ke saath nahi hilta) — jaise camera lens
   vignette screen ke edges pe fixed rehta hai, chahe scene ke andar content kahin bhi ho */
.ov-viz-bg{position:absolute;left:0;right:0;pointer-events:none;}
.ov-viz-vig-glow{
  position:absolute;inset:0;pointer-events:none;z-index:1;
  background:radial-gradient(ellipse 60% 55% at 50% 42%, rgba(91,233,255,.10), transparent 70%);
}
.ov-viz-vig-edge{
  position:absolute;inset:0;pointer-events:none;z-index:1;
  background:radial-gradient(ellipse 90% 90% at 50% 50%, transparent 45%, rgba(4,7,10,.85) 100%);
}
.ov-canvas-wrap{
  position:absolute;inset:0;width:100%;height:100%;box-sizing:border-box;
  transform-origin:center center;
  /* --stage-y JS se aata hai (var-row ke neeche). LEFT/RIGHT slot centres clamp hote hain taaki 200px loop / 126px
     diamond canvas ke edge se kat na jaayein aur narrow pane mein op circle se na takraayein. */
  --slot-left:max(12.5%, 108px);
  --slot-right:min(87.5%, calc(100% - 71px));
  /* Function frame: title pill (fixed height) frame ki upar wali edge pe centred hai. Konsa function window dikhe,
     yeh ab sirf CALL STACK se control hota hai. */
  --cf-top:16px; --cf-head-h:26px;
}
/* ---- Function execution frame (BASE) — CALL pe banta hai; existing body animations iske upar/andar chalti hain ---- */
.ov-viz-stage-row{flex:1;min-height:0;display:flex;min-width:0;position:relative;overflow:hidden;}
.ov-viz-stage-row .ov-viz-clip{min-width:0;}

.ov-cf.ov-cf-closed{visibility:hidden;pointer-events:none;}
.ov-callstack-frame.window-closed{opacity:.55;}
.ov-callstack-frame.switch-locked{cursor:not-allowed;}
.ov-cf{position:absolute;inset:6px;z-index:2;pointer-events:none;box-sizing:border-box;
  animation:ov-cf-in .28s cubic-bezier(.16,1,.3,1);isolation:isolate;}
/* Border/background frame ab ::before mein hai taaki sirf upar ki edge + title neeche khiske (--cf-top),
   andar ke children (track, print) ke absolute coordinates bilkul waise hi rahen.  */
.ov-cf::before{content:'';position:absolute;top:var(--cf-top);left:0;right:0;bottom:0;z-index:-1;pointer-events:none;box-sizing:border-box;
  border:1.5px solid rgba(94,234,212,.5);border-radius:14px;
  background:linear-gradient(160deg,rgba(94,234,212,.05),rgba(12,18,22,.12));box-shadow:0 0 26px rgba(94,234,212,.12),inset 0 0 30px rgba(94,234,212,.04);}
@keyframes ov-cf-in{from{opacity:0;transform:scale(.97);}to{opacity:1;transform:scale(1);}}
/* CS-3.6: shown when the Call Stack panel has a NON-current (older, paused-on-a-nested-call)
   invocation selected — dashed amber outline instead of the live teal, matching the
   .ov-callstack-frame.selected amber accent used in the list, so it reads as "you're looking at
   a paused frame" rather than the actually-executing one. */
.ov-cf-inspecting{animation:none;}
.ov-cf-inspecting::before{border-color:rgba(255,193,94,.65);border-style:dashed;
  box-shadow:0 0 26px rgba(255,193,94,.10),inset 0 0 30px rgba(255,193,94,.04);}
.ov-cf-inspecting .ov-cf-header{border-color:rgba(255,193,94,.7);}
.ov-cf-inspecting .ov-cf-header::after{content:'PAUSED';margin-left:4px;font-size:9px;letter-spacing:.1em;color:#ffc15e;}
/* CS-6.2: a recorded-flow selection is a completed, historical invocation being inspected —
   not a live caller merely paused mid-run — so it gets its own label instead of "PAUSED" on
   the same header, plus the position/name pill below. Same specificity as the rule above
   (two classes + a pseudo-element); declared after it, so this wins for frames that are both
   .ov-cf-inspecting and .ov-cf-recorded at once. */
.ov-cf-recorded .ov-cf-header::after{content:'RECORDED';color:#b98bff;}
.ov-cf-header{position:absolute;top:calc(var(--cf-top) - 1px);left:16px;transform:translateY(-50%);display:flex;align-items:center;gap:6px;height:var(--cf-head-h);box-sizing:border-box;padding:0 12px;border-radius:999px;
  background:#0c1116;border:1.5px solid rgba(94,234,212,.6);font-size:12px;color:#c7d1d6;white-space:nowrap;}
.ov-cf-recorded-pos{margin-left:2px;padding-left:8px;border-left:1px solid rgba(185,139,255,.4);color:#c9a8ff;font-size:10px;letter-spacing:.03em;text-transform:none;}
.ov-cf-print{position:relative;align-self:flex-start;margin-left:6px;display:flex;align-items:center;gap:8px;padding:7px 12px;border:1px solid rgba(185,139,255,.5);border-radius:8px;background:rgba(12,17,22,.94);color:#d9caff;font-size:11px;letter-spacing:.02em;white-space:nowrap;box-shadow:0 0 16px rgba(185,139,255,.12);animation:ov-cf-print-in .18s ease-out both;isolation:isolate;}
.ov-cf-print-dot{width:7px;height:7px;flex:0 0 7px;border-radius:50%;background:#b98bff;box-shadow:0 0 10px rgba(185,139,255,.8);}
@keyframes ov-cf-print-in{from{opacity:0;transform:translateY(4px);}to{opacity:1;transform:translateY(0);}}
.ov-cf-fn{color:#5eead4;font-style:italic;font-weight:700;}
.ov-cf-name{color:#e8f4f2;font-weight:700;}
.ov-cf-sig{color:#8a9aa0;}
.ov-cf::before{transition:opacity .22s ease;}
.ov-cf-track,.ov-cf-print{transition:opacity .22s ease;}
/* .ov-cf-lower = (args track + print box) ek column; position wahi jo pehle track ki thi. --cf-need sirf tab set hota hai jab print
   dikh raha ho, taaki bohot chhoti window mein bhi track+print frame ke andar rahein (default 118px = purana behaviour). */
.ov-cf-lower{position:absolute;left:18px;right:18px;top:min(calc(max(var(--stage-y-base, 40%), var(--stage-y, 40%)) + 102px), calc(100% - max(118px, var(--cf-need, 118px))));display:flex;flex-direction:column;align-items:stretch;gap:12px;}
.ov-cf-track{position:relative;display:flex;align-items:center;}
.ov-cf-inputs{display:flex;flex-direction:column;gap:8px;flex:0 0 auto;}
.ov-cf-row{display:flex;align-items:center;}
.ov-cf-port{display:inline-flex;flex-direction:column;align-items:center;justify-content:center;min-width:44px;max-width:88px;padding:3px 8px;box-sizing:border-box;
  border:1.5px solid rgba(94,234,212,.45);border-radius:8px;background:#0c1116;transition:border-color .25s,box-shadow .25s,opacity .25s;isolation:isolate;}
.ov-cf-port-label.ov-ident{text-transform:none;letter-spacing:.04em;}
.ov-cf-port-label{font-size:9px;letter-spacing:.08em;color:#67818d;text-transform:uppercase;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.ov-cf-port-val{font-size:14px;font-weight:700;color:#eafcff;max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}
.ov-cf-arg{border-color:rgba(255,209,102,.55);}
.ov-cf-wire{position:relative;height:2px;border-radius:2px;background:rgba(94,234,212,.18);overflow:hidden;opacity:.55;transition:opacity .25s;isolation:isolate;}
.ov-cf-wire-arg{width:34px;flex:0 0 auto;}
.ov-cf-wire-body{flex:1 1 auto;min-width:24px;margin:0 6px;display:flex;align-items:center;justify-content:center;overflow:visible;}
.ov-cf-body-label{position:absolute;top:-16px;font-size:9px;letter-spacing:.14em;text-transform:uppercase;color:#4c6a72;}
.ov-cf-wire::after{content:'';position:absolute;top:50%;left:-5px;width:10px;height:10px;border-radius:50%;
  background:#5eead4;box-shadow:0 0 10px rgba(94,234,212,.9);opacity:0;transform:translateY(-50%);}
.ov-cf-wire-arg::after{animation:ov-cf-arg-flow .55s cubic-bezier(.4,0,.2,1) infinite;}
@keyframes ov-cf-arg-flow{from{left:-5px;}to{left:calc(100% - 5px);}}
.ov-cf-ret{border-color:rgba(167,139,250,.55);}
/* phase-driven states: args -> params -> body -> return */
.ov-cf .ov-cf-param .ov-cf-port-val,.ov-cf .ov-cf-ret .ov-cf-port-val{opacity:0;}
.ov-cf .ov-cf-param{opacity:.4;}
.ov-cf .ov-cf-ret{opacity:.4;}
.ov-cf[data-phase="args"] .ov-cf-arg{box-shadow:0 0 16px rgba(255,209,102,.5);border-color:#ffd166;}
.ov-cf[data-phase="params"] .ov-cf-wire-arg{opacity:1;}
.ov-cf[data-phase="params"] .ov-cf-wire-arg::after{opacity:1;}
.ov-cf[data-phase="params"] .ov-cf-param,.ov-cf[data-phase="body"] .ov-cf-param,.ov-cf[data-phase="return"] .ov-cf-param{opacity:1;border-color:var(--cyan);box-shadow:0 0 14px rgba(91,233,255,.4);}
.ov-cf[data-phase="params"] .ov-cf-param .ov-cf-port-val,.ov-cf[data-phase="body"] .ov-cf-param .ov-cf-port-val,.ov-cf[data-phase="return"] .ov-cf-param .ov-cf-port-val{opacity:1;}
.ov-cf[data-phase="body"] .ov-cf-wire-body,.ov-cf[data-phase="return"] .ov-cf-wire-body{opacity:1;}
.ov-cf[data-phase="body"] .ov-cf-wire-body::after,.ov-cf[data-phase="return"] .ov-cf-wire-body::after{opacity:1;}
.ov-cf[data-phase="return"] .ov-cf-ret{opacity:1;border-color:#a78bfa;box-shadow:0 0 18px rgba(167,139,250,.55);}
.ov-cf[data-phase="return"] .ov-cf-ret .ov-cf-port-val{opacity:1;}
/* CS-6.3: a recorded (or older quick-snapshot) call frame is not mid-animation through
   args->params->body->return — it's a completed invocation being displayed all at once, so
   every port/wire renders in its final, fully-revealed state: parameters filled in and the
   return value shown, exactly as they were captured when that invocation finished. */
.ov-cf[data-phase="snapshot"] .ov-cf-wire-arg,.ov-cf[data-phase="snapshot"] .ov-cf-wire-arg::after,
.ov-cf[data-phase="snapshot"] .ov-cf-wire-body,.ov-cf[data-phase="snapshot"] .ov-cf-wire-body::after{opacity:1;}
.ov-cf[data-phase="snapshot"] .ov-cf-param{opacity:1;border-color:var(--cyan);box-shadow:0 0 14px rgba(91,233,255,.4);}
.ov-cf[data-phase="snapshot"] .ov-cf-param .ov-cf-port-val{opacity:1;}
.ov-cf[data-phase="snapshot"] .ov-cf-ret{opacity:1;border-color:#a78bfa;box-shadow:0 0 18px rgba(167,139,250,.55);}
.ov-cf[data-phase="snapshot"] .ov-cf-ret .ov-cf-port-val{opacity:1;}
.ov-var-row{position:absolute;top:14px;left:7%;right:7%;display:flex;gap:8px;flex-wrap:wrap;align-items:flex-start;z-index:3;
  transition:right .3s cubic-bezier(.4,0,.2,1);}
/* samples menu khula hai toh row ka right edge panel ki width jitna andar khinch jaata hai —
   varboxes jaldi wrap ho jaate hain, menu ke peeche chhupte nahi */
.ov-var-row.panel-open{right:200px;}
.ov-varbox{display:inline-flex;flex-direction:column;align-items:center;gap:2px;min-width:52px;padding:6px 10px;border:1.5px solid rgba(91,233,255,.4);border-radius:8px;background:linear-gradient(160deg,rgba(24,38,44,.9),rgba(12,18,22,.9));box-shadow:0 0 14px rgba(91,233,255,.1);transition:border-color .3s,box-shadow .3s;}
.ov-varbox.active{border-color:var(--cyan);box-shadow:0 0 24px rgba(91,233,255,.5),inset 0 0 20px rgba(91,233,255,.08);}
.ov-varbox-name{font-size:9px;letter-spacing:.04em;color:#67818d;text-transform:none;} /* variable names case-sensitive hain — jaisa code mein hai waisa dikhao */
.ov-varbox-val-wrap{position:relative;overflow:hidden;height:19px;min-width:34px;display:flex;align-items:center;justify-content:center;}
.ov-varbox-val{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;font-size:15px;font-weight:700;color:#eafcff;text-shadow:0 0 10px rgba(91,233,255,.4);white-space:nowrap;}
.ov-varbox-val-static{font-size:15px;font-weight:700;color:#eafcff;text-shadow:0 0 10px rgba(91,233,255,.4);white-space:nowrap;}
/* waiting / failed variable: SAME size as normal varbox (koi extra line nahi) — sirf colour + pulse se state dikhti hai */
.ov-varbox.pending .ov-varbox-name{color:#fbbf24;}
.ov-varbox.pending.failed .ov-varbox-name{color:#f87171;}
.ov-varbox-val-wrap.waiting-dots{color:#fbbf24;animation:ovwaitpulse 1.1s ease-in-out infinite;}
.ov-varbox-val-wrap.waiting-dots .ov-varbox-val{color:#fbbf24;text-shadow:0 0 10px rgba(251,191,36,.45);}
.ov-varbox.pending.failed .ov-varbox-val{color:#f87171;text-shadow:0 0 10px rgba(248,113,113,.45);}
@keyframes ovwaitpulse{0%,100%{opacity:.45;}50%{opacity:1;}}

/* naya variable canvas ke CENTER mein "materialize" hote hue dikhta hai, phir apni var-row slot tak fly karta hai.
   Centering transform yahan ek STATIC anchor wrapper pe hai, spawn-cell khud pe nahi — kyunki Framer Motion
   layoutId FLIP ke liye apna khud ka inline transform element pe likhta hai, jo CSS wale
   translate(-50%,-50%) ko overwrite kar deta tha → isi wajah se scale/position beech mein achanak "jump" karta tha. */
/* New variable formation happens directly below the operator hub. The operator is centered at
   50% / 40%, so this anchor keeps the spawn box on the exact same X axis and places its center
   just below the 112px operator circle (about a 2px visual gap). */
.ov-spawn-anchor{position:absolute;left:50%;top:calc(var(--stage-y, 40%) + 130px);transform:translate(-50%,-50%);z-index:5;
  }
.ov-spawn-anchor.panel-open{left:50%;}
/* centre column ke neeche kuch extra baitha ho (pinned loop ka CONTINUE/EXIT tag, ya docked pinned variable) toh spawn box usse neeche khisakta hai */
.ov-spawn-anchor.below-pinned-loop{top:calc(var(--stage-y, 40%) + 168px);}
.ov-spawn-anchor.below-pinned-var{top:calc(var(--stage-y, 40%) + 190px);}
.ov-spawn-cell{position:relative;border-color:var(--cyan);
  box-shadow:0 0 30px rgba(91,233,255,.5),inset 0 0 20px rgba(91,233,255,.12);}
/* confirm-pulse halo — box-shadow spread (ripple), border wale ring ki tarah nahi jo box ke apne
   border ke saath overlap karke double-outline deta tha */
.ov-spawn-cell::after{content:'';position:absolute;inset:0;border-radius:inherit;pointer-events:none;
  box-shadow:0 0 0 0 rgba(91,233,255,.55);animation:ovspawnpulse calc(.6s / var(--sv)) ease-out;}
@keyframes ovspawnpulse{from{box-shadow:0 0 0 0 rgba(91,233,255,.55);}to{box-shadow:0 0 0 18px rgba(91,233,255,0);}}

.ov-temp-row{position:absolute;left:50%;top:calc(var(--stage-y, 40%) - 66px);transform:translate(-50%,-100%);display:flex;gap:10px;z-index:1;
  }
.ov-temp-row.panel-open{left:38%;}
.ov-tempbox{display:inline-flex;align-items:center;justify-content:center;min-width:40px;padding:5px 9px;
  border:1.5px dashed rgba(255,180,84,.55);border-radius:8px;background:rgba(24,20,12,.7);
  font-size:13px;font-weight:600;color:var(--amber);text-shadow:0 0 8px rgba(255,180,84,.4);}

.ov-selected-component{position:absolute;left:50%;top:var(--stage-y, 40%);transform:translate(-50%,-50%);z-index:8;cursor:pointer;transition:filter .2s ease;}
/* Focus selection must never change component scale. Each visual keeps its native geometry; selection only changes its slot. */
.ov-selected-component:hover{filter:brightness(1.12);}
.ov-selected-variable{top:calc(var(--stage-y, 40%) + 118px);min-width:58px;padding:8px 13px;border:1.5px solid var(--cyan);border-radius:9px;background:linear-gradient(160deg,rgba(24,38,44,.96),rgba(12,18,22,.96));box-shadow:0 0 24px rgba(91,233,255,.28),0 0 0 2px rgba(255,209,102,.75);display:flex;flex-direction:column;align-items:center;gap:2px;}
.ov-selected-op{width:112px;height:112px;box-sizing:border-box;border-radius:50%;border:1.5px solid var(--cyan);display:flex;align-items:center;justify-content:center;background:radial-gradient(circle at 35% 30%,rgba(91,233,255,.15),rgba(12,18,22,.95));box-shadow:0 0 38px rgba(91,233,255,.38),0 0 0 2px rgba(255,209,102,.75),inset 0 0 24px rgba(91,233,255,.1);}
.ov-selected-condition{position:relative;display:block;width:126px;height:126px;}
.ov-selected-loop{position:relative;display:flex;flex-direction:column;align-items:center;justify-content:center;width:200px;height:126px;}
.ov-selected-loop .ov-loop-stage{width:200px;height:118px;}
.ov-selected-source{box-shadow:0 0 0 2px rgba(255,209,102,.8),0 0 18px rgba(255,209,102,.16);}
/* ANIMATION PANEL DISTRIBUTION: 25% | 50% | 25%.
   Left quarter = LOOP (12.5% center), middle half = OPERATOR (50%),
   right quarter = CONDITIONAL (87.5% center). */
.ov-core{position:absolute;left:50%;top:var(--stage-y, 40%);transform:translate(-50%,-50%);width:112px;height:112px;box-sizing:border-box;border-radius:50%;
  border:1.5px solid var(--cyan);display:flex;align-items:center;justify-content:center;z-index:1;
  background:radial-gradient(circle at 35% 30%,rgba(91,233,255,.15),rgba(12,18,22,.9));
  box-shadow:0 0 40px rgba(91,233,255,.4),inset 0 0 24px rgba(91,233,255,.1);
  }
.ov-core.panel-open{left:50%;}
/* jab loop active ho (activeLoop truthy) tab operator circle ko loop-stage/badge se hata kar
   neeche shift karte hain — warna dono center-stage (~52% top) pe overlap ho jaate the */
.ov-core.with-loop{top:var(--stage-y, 40%);}
/* SIDE LANE — jab op/condition/loop mein se koi center pe hai, baaki fixed-size components
   ek hi horizontal lane mein rehte hain. No attention scaling, no vertical dancing. */
.ov-core.side{transform:translate(-50%,-50%);cursor:pointer;z-index:6;}
.ov-core.side:hover{filter:brightness(1.2);}
.ov-core.pinned{box-shadow:0 0 0 3px #ffd166,0 0 40px rgba(91,233,255,.4),inset 0 0 24px rgba(91,233,255,.1);}
.ov-core-symbol{font-size:32px;font-weight:700;color:#eafcff;text-shadow:0 0 18px rgba(91,233,255,.6);}
/* literal (constant) operand box — operator circle ke just UPAR, dotted border. Sirf opacity animate hoti hai (scale nahi),
   taaki connector endpoints stable rahein. */
.ov-lit-row{position:absolute;left:50%;bottom:calc(100% + 24px);transform:translateX(-50%);display:flex;gap:10px;z-index:2;pointer-events:none;}
.ov-litbox{display:inline-flex;flex-direction:column;align-items:center;gap:2px;min-width:52px;padding:6px 10px;
  border:1.5px dashed rgba(255,209,102,.8);border-radius:8px;background:rgba(12,18,22,.9);
  box-shadow:0 0 12px rgba(255,209,102,.18);animation:ovlitin .2s ease-out both;}
.ov-litbox-name{font-size:9px;letter-spacing:.14em;text-transform:uppercase;color:#ffd166;opacity:.85;}
.ov-litbox-val{font-size:15px;font-weight:700;color:#eafcff;line-height:1.2;}
/* variable operand ki temporary dotted copy (i = i + n mein n): label variable ka naam hai, isliye uppercase nahi */
.ov-litbox.copy .ov-litbox-name{text-transform:none;letter-spacing:.04em;font-size:10px;font-weight:700;}
@keyframes ovlitin{from{opacity:0;}to{opacity:1;}}

/* if/elif/else decision diamond — reuses ov-core ka hi central "processing hub" spot,
   kyunki activeOp aur activeCondition kabhi ek saath nahi dikhte (ek waqt mein ek hi
   line animate hoti hai), isliye same stage share karna visually consistent lagta hai */
/* Animation panel: true 25% | 50% | 25% spatial sections.
   Component centers are 12.5% | 50% | 87.5% of the actual animation canvas. */
.ov-diamond-wrap{position:absolute;left:var(--slot-right, 87.5%);top:var(--stage-y, 40%);width:126px;height:126px;transform:translate(-50%,-50%);z-index:3;
  display:block;transition:none;}
.ov-diamond-wrap.panel-open{left:var(--slot-right, 87.5%);}
/* jab for/while loop ke andar condition (diamond) bhi active ho, tab loop-wrap ka
   content (LAP badge / CONTINUE-EXIT tag) neeche tak extend hota hai — is class se
   diamond apne aap thoda aur neeche shift ho jaata hai taaki dono kabhi overlap na karein */
.ov-diamond-wrap.with-loop{top:var(--stage-y, 40%);}
.ov-diamond-wrap.side{transform:translate(-50%,-50%);cursor:pointer;z-index:6;}
.ov-diamond-wrap.side:hover{filter:brightness(1.2);}
.ov-diamond-wrap.preview .ov-diamond-shape{opacity:.8;}
.ov-diamond-wrap.pinned .ov-diamond{box-shadow:0 0 0 3px #ffd166,0 0 30px rgba(255,143,208,.35),inset 0 0 20px rgba(255,143,208,.1);}
.ov-diamond{width:89.1px;height:89.1px;box-sizing:border-box;position:absolute;left:50%;top:50%;margin:0;transform:translate(-50%,-50%);}
.ov-diamond-shape{position:absolute;inset:0;transform:rotate(45deg);border-radius:16px;
  border:1.5px solid #ff8fd0;
  background:radial-gradient(circle at 35% 30%,rgba(255,143,208,.15),rgba(12,18,22,.92));
  box-shadow:0 0 30px rgba(255,143,208,.35),inset 0 0 20px rgba(255,143,208,.1);
  transition:border-color .25s ease,box-shadow .25s ease;}
.ov-diamond.true .ov-diamond-shape{border-color:#3affc0;box-shadow:0 0 34px rgba(58,255,192,.55),inset 0 0 20px rgba(58,255,192,.15);}
.ov-diamond.false .ov-diamond-shape{border-color:#ff4a6a;box-shadow:0 0 34px rgba(255,74,106,.55),inset 0 0 20px rgba(255,74,106,.15);}
.ov-diamond-label{position:absolute;inset:0;display:flex;align-items:center;justify-content:center;text-align:center;
  padding:14px 16px 0;box-sizing:border-box;font-size:12.5px;font-weight:600;color:#eafcff;text-shadow:0 0 10px rgba(91,233,255,.5);
  line-height:1.3;word-break:break-word;}
.ov-diamond-kind{position:absolute;top:9px;left:50%;transform:translateX(-50%);z-index:2;font-size:9.5px;
  letter-spacing:.16em;text-transform:uppercase;color:#67818d;white-space:nowrap;}

.ov-diamond-wrap .ov-branch-row{position:absolute;left:50%;top:calc(50% + 63px);transform:translateX(-50%);display:flex;gap:64px;margin-top:0;}
.ov-selected-condition .ov-branch-row{position:absolute;left:50%;top:calc(50% + 63px);transform:translateX(-50%);display:flex;gap:64px;margin-top:0;}
.ov-branch-tag{padding:4px 13px;border-radius:20px;font-size:10.5px;letter-spacing:.09em;text-transform:uppercase;
  border:1.5px solid rgba(255,255,255,.14);color:#4d5c65;background:rgba(12,18,22,.7);
  transition:border-color .25s ease,color .25s ease,box-shadow .25s ease,background .25s ease;white-space:nowrap;}
.ov-branch-tag.taken.true{border-color:#3affc0;color:#3affc0;box-shadow:0 0 16px rgba(58,255,192,.4);background:rgba(58,255,192,.08);}
.ov-branch-tag.taken.false{border-color:#ff4a6a;color:#ff4a6a;box-shadow:0 0 16px rgba(255,74,106,.4);background:rgba(255,74,106,.08);}
.ov-branch-tag-solo{margin-top:30px;}
/* SWITCH FLOW (match/case) — app ke baaki components (diamond / loop track / branch tags) ka hi palette:
   pink = deciding, cyan = checking, #3affc0 = matched/true, #ff4a6a = no match/false */
.ov-diamond-wrap.switch,.ov-selected-condition.switch{width:256px;height:auto;
  /* side slot mein 256px ka switch canvas ke right edge se na kate (half-width 128 + 8px margin) */
  --slot-right:min(87.5%, calc(100% - 136px));}
.ov-sw{position:relative;width:256px;}
.ov-sw-lines{position:absolute;left:0;top:0;pointer-events:none;}
.ov-sw-lines path{fill:none;stroke:rgba(91,233,255,.22);stroke-width:2;stroke-linejoin:round;}
.ov-sw-pill{position:absolute;top:0;left:50%;transform:translateX(-50%);height:30px;padding:0 16px;display:flex;align-items:center;gap:8px;white-space:nowrap;
  border-radius:15px;border:1.5px solid #ff8fd0;
  background:radial-gradient(circle at 35% 30%,rgba(255,143,208,.15),rgba(12,18,22,.92));
  box-shadow:0 0 24px rgba(255,143,208,.35),inset 0 0 14px rgba(255,143,208,.1);
  transition:border-color .25s ease,box-shadow .25s ease;}
.ov-sw-pill.true{border-color:#3affc0;box-shadow:0 0 28px rgba(58,255,192,.5),inset 0 0 14px rgba(58,255,192,.15);}
.ov-sw-pill.false{border-color:#ff4a6a;box-shadow:0 0 28px rgba(255,74,106,.5),inset 0 0 14px rgba(255,74,106,.15);}
.ov-sw-kind{font-size:9.5px;letter-spacing:.16em;text-transform:uppercase;color:#67818d;}
.ov-sw-subj{font-size:12.5px;font-weight:600;color:#eafcff;text-shadow:0 0 10px rgba(91,233,255,.5);}
.ov-sw-row{position:absolute;left:24px;right:0;height:36px;box-sizing:border-box;display:flex;align-items:center;gap:8px;padding:0 10px;
  border-radius:10px;border:1.5px solid rgba(255,255,255,.14);
  background:linear-gradient(160deg,rgba(24,38,44,.96),rgba(12,18,22,.96));
  transition:border-color .25s ease,background .25s ease,box-shadow .25s ease;}
.ov-sw-k{flex:none;font-size:11.5px;font-weight:600;color:#eafcff;}
.ov-sw-b{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;color:#67818d;transition:color .25s ease;}
.ov-sw-badge{flex:none;padding:2px 8px;border-radius:20px;font-size:9px;letter-spacing:.07em;text-transform:uppercase;white-space:nowrap;
  border:1.5px solid rgba(255,255,255,.14);background:rgba(12,18,22,.7);}
.ov-sw-row.checking{border-color:#5be9ff;background:radial-gradient(circle at 20% 30%,rgba(91,233,255,.16),rgba(12,18,22,.94));
  box-shadow:0 0 22px rgba(91,233,255,.4),inset 0 0 14px rgba(91,233,255,.1);}
.ov-sw-row.checking .ov-sw-badge{border-color:#5be9ff;color:#5be9ff;background:rgba(91,233,255,.08);}
.ov-sw-row.nomatch{border-color:#ff4a6a;background:radial-gradient(circle at 20% 30%,rgba(255,74,106,.16),rgba(12,18,22,.94));
  box-shadow:0 0 22px rgba(255,74,106,.45),inset 0 0 14px rgba(255,74,106,.12);}
.ov-sw-row.nomatch .ov-sw-badge{border-color:#ff4a6a;color:#ff4a6a;background:rgba(255,74,106,.08);}
.ov-sw-row.matched{border-color:#3affc0;background:radial-gradient(circle at 20% 30%,rgba(58,255,192,.16),rgba(12,18,22,.94));
  box-shadow:0 0 22px rgba(58,255,192,.45),inset 0 0 14px rgba(58,255,192,.12);}
.ov-sw-row.matched .ov-sw-badge{border-color:#3affc0;color:#3affc0;background:rgba(58,255,192,.08);}
.ov-sw-row.matched .ov-sw-b{color:#9ff5dc;}
.ov-sw-row.final{border-color:rgba(58,255,192,.5);box-shadow:0 0 12px rgba(58,255,192,.18);}
.ov-sw-dot{position:absolute;width:9px;height:9px;margin:-4.5px 0 0 -4.5px;border-radius:50%;background:#5be9ff;box-shadow:0 0 10px rgba(91,233,255,.9);z-index:2;
  transition:left .24s ease,top .24s ease,background .2s ease,box-shadow .2s ease,opacity .25s ease;}
.ov-sw-dot.red{background:#ff4a6a;box-shadow:0 0 10px rgba(255,74,106,.9);}
.ov-sw-dot.green{background:#3affc0;box-shadow:0 0 10px rgba(58,255,192,.9);animation:ovswpulse .9s ease-out infinite;}
.ov-sw-dot.hide{opacity:0;}
@keyframes ovswpulse{0%{box-shadow:0 0 0 0 rgba(58,255,192,.6),0 0 10px rgba(58,255,192,.9);}100%{box-shadow:0 0 0 12px rgba(58,255,192,0),0 0 10px rgba(58,255,192,.9);}}
.ov-sw-tags{position:absolute;left:0;right:0;display:flex;justify-content:center;gap:8px;}

/* for/while loop track — same horizontal animation row as the other components;
   taaki loop-body ki arithmetic (jo central stage use karti hai) is se overlap na kare */
.ov-loop-wrap.preview .ov-loop-pulse-dot{display:block;}
.ov-loop-live-selected{box-shadow:none !important;}
.ov-loop-live-selected .ov-loop-node{border-color:var(--cyan);box-shadow:0 0 26px rgba(91,233,255,.3),inset 0 0 16px rgba(91,233,255,.08);}
.ov-loop-live-selected .ov-loop-node.for{border-color:#ffa94d;box-shadow:0 0 26px rgba(255,169,77,.35),inset 0 0 16px rgba(255,169,77,.1);}
.ov-loop-live-selected .ov-loop-node.while{border-color:#74c0fc;box-shadow:0 0 26px rgba(116,192,252,.35),inset 0 0 16px rgba(116,192,252,.1);}
.ov-loop-live-selected .ov-loop-node.true{border-color:#3affc0;box-shadow:0 0 30px rgba(58,255,192,.5),inset 0 0 16px rgba(58,255,192,.12);}
.ov-loop-live-selected .ov-loop-node.false{border-color:#ff4a6a;box-shadow:0 0 30px rgba(255,74,106,.5),inset 0 0 16px rgba(255,74,106,.12);}
.ov-loop-live-selected .ov-loop-track-path{opacity:1;}
.ov-loop-live-selected .ov-loop-pulse-dot{opacity:1;}

.ov-loop-wrap.preview .ov-loop-track-path{opacity:.72;}
.ov-loop-wrap.preview .ov-loop-node{opacity:.9;}
/* height is FIXED (matches .ov-diamond-wrap's 126px) rather than auto, and the badge/tag
   labels below the track are position:absolute (like .ov-diamond-wrap's .ov-branch-row) so
   they never inflate this box. Otherwise centering this box with translate(-50%,-50%) would
   center the (stage + badge + tag) stack instead of the stage itself, pulling the loop
   track visually below the op-circle/diamond's centers even though all three share top:40%. */
.ov-loop-wrap{position:absolute;left:var(--slot-left, 12.5%);top:var(--stage-y, 40%);width:200px;height:126px;transform:translate(-50%,-50%);z-index:4;
  display:flex;flex-direction:column;align-items:center;justify-content:center;transition:none;}
.ov-loop-wrap.panel-open{left:var(--slot-left, 12.5%);}
.ov-loop-stage{position:relative;width:200px;height:118px;}
.ov-loop-track-svg{position:absolute;inset:0;width:100%;height:100%;overflow:visible;}
.ov-loop-track-path{fill:none;stroke:rgba(91,233,255,.22);stroke-width:2;}
.ov-loop-pulse-dot{fill:#5be9ff;filter:drop-shadow(0 0 6px rgba(91,233,255,.9));}
.ov-loop-pulse-dot.exit{fill:#ff4a6a;filter:drop-shadow(0 0 6px rgba(255,74,106,.9));}
.ov-loop-return-arrow{position:absolute;left:50%;bottom:8px;transform:translateX(-50%);
  font-size:15px;color:rgba(91,233,255,.4);}
.ov-loop-node{position:absolute;left:50%;top:50%;transform:translate(-50%,-50%);min-width:96px;
  padding:18px 10px 8px;border-radius:14px;border:1.5px solid var(--cyan);text-align:center;
  background:radial-gradient(circle at 35% 30%,rgba(91,233,255,.15),rgba(12,18,22,.92));
  box-shadow:0 0 26px rgba(91,233,255,.3),inset 0 0 16px rgba(91,233,255,.08);
  transition:border-color .25s ease,box-shadow .25s ease;}
.ov-loop-node.for{border-color:#ffa94d;box-shadow:0 0 26px rgba(255,169,77,.35),inset 0 0 16px rgba(255,169,77,.1);}
.ov-loop-node.while{border-color:#74c0fc;box-shadow:0 0 26px rgba(116,192,252,.35),inset 0 0 16px rgba(116,192,252,.1);}
.ov-loop-node.true{border-color:#3affc0;box-shadow:0 0 30px rgba(58,255,192,.5),inset 0 0 16px rgba(58,255,192,.12);}
.ov-loop-node.false{border-color:#ff4a6a;box-shadow:0 0 30px rgba(255,74,106,.5),inset 0 0 16px rgba(255,74,106,.12);}
.ov-loop-node.exit{opacity:.55;}

.ov-loop-heading{
  position:absolute;
  top:7px;
  left:50%;
  transform:translateX(-50%);
  z-index:2;
  font-size:10px;
  letter-spacing:.14em;
  text-transform:uppercase;
  opacity:.8;
}

/* Reserve space for the header so the loop value never overlaps after remount/refresh. */
.ov-loop-node{padding-top:24px;}

.ov-loop-node-text{font-size:13px;font-weight:600;color:#eafcff;text-shadow:0 0 10px rgba(91,233,255,.5);white-space:nowrap;}
.ov-loop-node-text.small{font-size:11px;white-space:normal;max-width:150px;
  display:-webkit-box;-webkit-line-clamp:2;-webkit-box-orient:vertical;overflow:hidden;}
.ov-loop-node-var{color:#5be9ff;margin-right:5px;}
.ov-loop-node-eq{opacity:.5;margin-right:5px;}
.ov-loop-wrap.side{transform:translate(-50%,-50%);cursor:pointer;z-index:6;}
.ov-loop-wrap.side:hover{filter:brightness(1.2);}
.ov-loop-wrap.pinned .ov-loop-node{box-shadow:0 0 0 3px #ffd166,0 0 26px rgba(91,233,255,.3),inset 0 0 16px rgba(91,233,255,.08);}
.ov-loop-badge{position:absolute;left:50%;top:calc(50% + 63px);transform:translateX(-50%);margin-top:0;
  padding:3px 12px;border-radius:20px;font-size:10px;letter-spacing:.12em;
  border:1px solid rgba(91,233,255,.3);color:#5be9ff;background:rgba(12,18,22,.75);white-space:nowrap;}
.ov-loop-tag{position:absolute;left:50%;top:calc(50% + 106px);transform:translateX(-50%);margin-top:0;
  padding:3px 12px;border-radius:20px;font-size:10px;letter-spacing:.08em;
  text-transform:uppercase;border:1.5px solid rgba(255,255,255,.14);color:#4d5c65;background:rgba(12,18,22,.7);}
.ov-loop-tag.cont{border-color:#3affc0;color:#3affc0;box-shadow:0 0 14px rgba(58,255,192,.35);background:rgba(58,255,192,.08);}
.ov-loop-tag.exit{border-color:#ff4a6a;color:#ff4a6a;box-shadow:0 0 14px rgba(255,74,106,.35);background:rgba(255,74,106,.08);}

.ov-card-marker{position:absolute;left:56%;top:50%;width:1px;height:1px;}
.ov-output-card-wrap{position:absolute;inset:0;pointer-events:none;display:flex;align-items:center;justify-content:center;}
.ov-output-card{position:absolute;left:56%;top:50%;width:220px;height:150px;transform:translate(-50%,-50%) scale(.4);
  background:linear-gradient(160deg,rgba(24,38,44,.92),rgba(12,18,22,.92));border:1.5px solid rgba(91,233,255,.65);border-radius:16px;
  display:flex;flex-direction:column;align-items:center;justify-content:center;gap:6px;
  box-shadow:0 0 40px rgba(91,233,255,.15),inset 0 0 30px rgba(91,233,255,.05);transition:transform .5s cubic-bezier(.2,1.1,.3,1);}
.ov-output-card.show{transform:translate(-50%,-50%) scale(1);}
.ov-output-card .lbl{font-size:11px;letter-spacing:.12em;color:#67818d;text-transform:uppercase;}
.ov-output-card .val{font-size:36px;font-weight:700;color:#eafcff;text-shadow:0 0 18px rgba(91,233,255,.55);}
.ov-output-card .corner{position:absolute;width:10px;height:10px;border-color:var(--cyan);border-style:solid;opacity:.8;}
.ov-output-card .tl{top:8px;left:8px;border-width:2px 0 0 2px;} .ov-output-card .tr{top:8px;right:8px;border-width:2px 2px 0 0;}
.ov-output-card .bl{bottom:8px;left:8px;border-width:0 0 2px 2px;} .ov-output-card .br{bottom:8px;right:8px;border-width:0 2px 2px 0;}

/* terminal ab canvas ke UPAR floating nahi — ek DOCKED panel hai, canvas ke just neeche, editor
   panel jaisa hi apna section. Height ab sirf inline style (terminalHeight state) se aati hai — VS
   Code jaisa manual resize, top-edge par drag-handle se. Content ke hisaab se koi auto-resize nahi. */
.ov-terminal-dock{flex:0 0 auto;width:100%;overflow:hidden;position:relative;
  border-top:1.5px solid rgba(91,233,255,.55);}
.ov-terminal-resize-handle{position:absolute;top:-4px;left:0;right:0;height:9px;cursor:ns-resize;z-index:5;}
.ov-terminal-resize-handle::after{content:'';position:absolute;top:4px;left:0;right:0;height:2px;
  background:transparent;transition:background .15s ease;}
.ov-terminal-resize-handle:hover::after,.ov-terminal-resize-handle.dragging::after{background:rgba(91,233,255,.6);}
.ov-terminal-card{width:100%;height:100%;background:linear-gradient(160deg,rgba(24,38,44,.94),rgba(8,12,15,.96));
  display:flex;flex-direction:column;box-shadow:inset 0 0 34px rgba(91,233,255,.10);overflow:hidden;position:relative;}
.ov-terminal-card::after{content:'';position:absolute;inset:0;pointer-events:none;z-index:1;
  background:repeating-linear-gradient(180deg,rgba(91,233,255,.05) 0px,rgba(91,233,255,.05) 1px,transparent 1px,transparent 3px);
  mix-blend-mode:screen;opacity:.5;}
.ov-terminal-card .corner{position:absolute;width:10px;height:10px;border-color:var(--cyan);border-style:solid;opacity:.8;z-index:2;}
.ov-terminal-card .tl{top:8px;left:8px;border-width:2px 0 0 2px;} .ov-terminal-card .tr{top:8px;right:8px;border-width:2px 2px 0 0;}
.ov-terminal-card .bl{bottom:8px;left:8px;border-width:0 0 2px 2px;} .ov-terminal-card .br{bottom:8px;right:8px;border-width:0 2px 2px 0;}
.ov-terminal-head{flex:0 0 auto;padding:10px 16px;font-size:11px;letter-spacing:.14em;color:#8fa3ac;text-transform:uppercase;
  border-bottom:1px solid rgba(91,233,255,.25);display:flex;align-items:center;justify-content:space-between;position:relative;z-index:2;}
.ov-terminal-live{display:flex;align-items:center;gap:6px;color:#3affc0;font-size:10px;letter-spacing:.12em;}
.ov-terminal-live .dot{width:6px;height:6px;border-radius:50%;background:#3affc0;box-shadow:0 0 8px #3affc0;animation:ovpulse 1.4s ease-in-out infinite;}
.ov-terminal-back{background:transparent;border:1px solid rgba(91,233,255,.5);color:var(--cyan);font-size:10px;letter-spacing:.08em;
  text-transform:uppercase;padding:4px 10px;border-radius:6px;cursor:pointer;transition:background .2s,box-shadow .2s;}
.ov-terminal-back:hover{background:rgba(91,233,255,.12);box-shadow:0 0 10px rgba(91,233,255,.3);}
.ov-terminal-auto{background:transparent;border:1px solid rgba(143,163,172,.45);color:#8fa3ac;font-size:10px;letter-spacing:.08em;
  text-transform:uppercase;padding:4px 10px;border-radius:6px;cursor:pointer;transition:background .2s,box-shadow .2s,color .2s,border-color .2s;}
.ov-terminal-auto:hover{border-color:var(--cyan);color:var(--cyan);}
.ov-terminal-auto.on{border-color:#3affc0;color:#3affc0;background:rgba(58,255,192,.10);box-shadow:0 0 10px rgba(58,255,192,.25);}
/* "LATEST" banner: terminal body bottom pe nahi hai toh card ke bilkul neeche ek patli (~30px), edge-to-edge
   strip — floating box nahi, taaki kam se kam jagah le. Sirf arrow + last line (+ unseen ho toh chhota badge).
   Pehle yeh naya output aate hi INSTANTLY pop-in ho jaata tha — print connector (line se terminal tak) abhi
   udd hi raha hota tha ki banner (aur uska text) pehle se hi poora dikh raha hota. Ab entrance ko connector
   ke draw-time (JS ke DRAW_MS=260ms) jitna delay diya hai, taaki banner sirf TABHI dikhe jab connector
   waqai reach kar chuka ho — "data pehle pahunchta hai, phir dikhta hai" wala sahi order. */
.ov-terminal-latest{position:absolute;left:0;right:0;bottom:0;z-index:4;display:flex;align-items:center;gap:8px;
  height:30px;padding:0 14px;border:0;border-top:1px solid rgba(91,233,255,.35);border-radius:0;cursor:pointer;text-align:left;
  background:rgba(8,12,15,.93);color:#8fa3ac;font:inherit;font-size:12px;line-height:1;letter-spacing:.04em;transition:background .2s,border-color .2s;
  animation:ovlatestrise .18s ease-out both;animation-delay:260ms;}
.ov-terminal-latest:hover{background:rgba(16,30,36,.97);border-top-color:var(--cyan);}
.ov-terminal-latest .arrow{flex:0 0 auto;color:var(--cyan);font-weight:700;}
.ov-terminal-latest .txt{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#3affc0;opacity:.7;}
.ov-terminal-latest .badge{flex:0 0 auto;padding:3px 8px;border-radius:999px;background:rgba(58,255,192,.18);
  color:#3affc0;font-size:10px;letter-spacing:.08em;text-transform:uppercase;}
.ov-terminal-latest.fresh{border-top-color:#3affc0;background:rgba(14,38,34,.95);
  animation:ovlatestrise .18s ease-out both,ovlatestglow 1.6s ease-in-out infinite;animation-delay:260ms,260ms;}
.ov-terminal-latest.fresh .txt{opacity:1;}
@keyframes ovlatestrise{from{opacity:0;transform:translateY(4px);}to{opacity:1;transform:translateY(0);}}
@keyframes ovlatestglow{0%,100%{box-shadow:inset 0 1px 6px rgba(58,255,192,.10);}50%{box-shadow:inset 0 1px 10px rgba(58,255,192,.35);}}
/* upar wala "peek" banner: purani (scroll ke upar chali gayi) output line ke connector ke liye, us line ka text dikhata hai.
   Print connector ke violet accent se match karta hai. Connector ke baad khud hat jaata hai. */
.ov-terminal-peek{position:absolute;left:0;right:0;top:0;z-index:4;display:flex;align-items:center;gap:8px;
  height:30px;padding:0 14px;border:0;border-bottom:1px solid rgba(185,139,255,.6);border-radius:0;cursor:pointer;text-align:left;
  background:rgba(16,11,26,.95);color:#8fa3ac;font:inherit;font-size:12px;line-height:1;letter-spacing:.04em;transition:background .2s;}
.ov-terminal-peek:hover{background:rgba(28,18,46,.97);}
.ov-terminal-peek .arrow{flex:0 0 auto;color:#b98bff;font-weight:700;}
.ov-terminal-peek .txt{flex:1;min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;color:#d6c2ff;}
.ov-terminal-peek .badge{flex:0 0 auto;padding:3px 8px;border-radius:999px;background:rgba(185,139,255,.18);color:#c9a8ff;font-size:10px;letter-spacing:.08em;}
.ov-terminal-bodywrap{flex:1;min-height:0;position:relative;display:flex;flex-direction:column;}
.ov-terminal-body{flex:1;min-height:0;overflow:auto;padding:12px 16px;color:#3affc0;font-size:13px;line-height:1.9;position:relative;z-index:2;text-align:left;}
.ov-terminal-row{text-shadow:0 0 6px rgba(58,255,192,.5);animation:ovrowin .3s ease-out;}
.ov-terminal-row .prompt{color:var(--cyan);text-shadow:0 0 6px rgba(91,233,255,.6);margin-right:2px;}
@keyframes ovrowin{from{opacity:0;transform:translateX(-4px);}to{opacity:1;transform:translateX(0);}}
.ov-terminal-cursor{display:inline-block;width:7px;height:14px;background:#3affc0;box-shadow:0 0 8px #3affc0;animation:ovcursor 1s step-end infinite;}
@keyframes ovcursor{0%,49%{opacity:1;}50%,100%{opacity:0;}}

/* fixed full-viewport svg: declare connectors (spawned dynamically) + flow connector (output) */
.ov-flow-svg{position:fixed;inset:0;width:100vw;height:100vh;pointer-events:none;z-index:80;overflow:visible;}
.ov-draw-path{fill:none;stroke:var(--cyan);stroke-width:2;filter:drop-shadow(0 0 5px rgba(91,233,255,.7));}
.ov-flow-path{fill:none;stroke:var(--cyan);stroke-width:2;stroke-linecap:round;filter:drop-shadow(0 0 4px rgba(91,233,255,.7));
  stroke-dasharray:2 14;animation:ovdashflow calc(1s / var(--sv)) linear infinite;opacity:0;transition:opacity .35s ease;}
.ov-flow-path.show{opacity:1;}
@keyframes ovdashflow{to{stroke-dashoffset:-160;}}
.ov-pulse-dot{position:fixed;width:7px;height:7px;border-radius:50%;background:#fff;box-shadow:0 0 10px 3px var(--cyan);
  animation:ovtravel calc(1.8s / var(--sv)) linear infinite;opacity:0;transition:opacity .3s ease;z-index:81;pointer-events:none;}
.ov-pulse-dot.show{opacity:1;}
@keyframes ovtravel{from{offset-distance:0%;}to{offset-distance:100%;}}

@media (prefers-reduced-motion: reduce){
  .ov-eyebrow::before{animation:none;} .ov-pulse-dot{animation:none;} .ov-flow-path{animation:none;}
}

/* PAUSE FREEZE: Pause button dabne par .ov-page ko 'paused' class milti hai. Do cheezein karta
   hai — (1) har native CSS @keyframes animation (dash-flow, cursor-blink, pulse-glow, spawn-pulse,
   row-slide-in, LIVE dot) ko browser ke apne animation-play-state se EXACT usi frame pe freeze
   karta hai; (2) har CSS transition (box/panel ke left-top shifts, color/glow crossfades) ko
   turant hata deta hai — jo unhe "jump" nahi karata, balki jo bhi interpolated value us waqt
   render ho rahi thi wahi hold ho jaati hai, kyunki transition sirf FUTURE value-changes ko
   animate karta hai. JS-driven cheezein (connector stroke-draw ka rAF tick, setTimeout chain) alag
   se pause hoti hain (dekho: pauseAllPausableTimers / rAF loop ka isPausedRef check). */
.ov-page.paused *:not(.ov-editor-area):not(.ov-editor-area *){animation-play-state:paused!important;transition:none!important;}
`;