import sys
import io
import ast
import re

# ============================================================
# LINE-BY-LINE EXECUTION ENGINE — v2 (block-aware)
# ------------------------------------------------------------
# v1 recap: har physical line ko ALAG exec() karta tha. Isse
# if/elif/else kabhi kaam nahi karega — "if a > 5:" akele exec
# hote hi Python syntax error dega, kyunki uska indented body
# saath nahi hai.
#
# v2 idea: code ko ast.parse se TOP-LEVEL statements mein todo
# (ek "if/elif/else" chain = ek statement, ek "x = 5" bhi apna
# ek statement). Har top-level statement ko EK saath exec karo
# (taaki Python ka control flow — kaunsi branch chalegi — sahi
# resolve ho), lekin us exec ke ANDAR sys.settrace laga do taaki
# har individual line (chahe if ke andar ho) apni khud ki entry
# generate kare, jaisa v1 mein hota tha.
#
# Resilience bhi bachi rehti hai: agar ek top-level statement
# (poora if-block, ya ek line) fail ho jaaye, execution agle
# top-level statement pe chala jaata hai — bas ab granularity
# "ek statement" hai, "ek physical line" nahi (blocks ke liye
# yeh zaroori hai, warna if/else kabhi chal hi nahi sakta).
# ============================================================


IF_RE = re.compile(r'^if\s+(.*):$')
ELIF_RE = re.compile(r'^elif\s+(.*):$')
WHILE_RE = re.compile(r'^while\s+(.*):$')
FUNC_DEF_RE = re.compile(r'^def\s+(\w+)\s*\((.*)\)\s*:$')
RETURN_RE = re.compile(r'^return\b')
FOR_RE = re.compile(r'^for\s+(.+?)\s+in\s+(.*):$')

def _strip_py_comment(line):
    """Line se Python '#' comment hata deta hai (string literal ke andar ka '#'
    nahi chhedta). Block-header regexes ':$' pe end hote hain, isliye
    'for i in range(3):  # loop' jaisi line bina iske match hi nahi hoti."""
    quote = None
    i = 0
    while i < len(line):
        ch = line[i]
        if quote:
            if ch == '\\':
                i += 1
            elif ch == quote:
                quote = None
        elif ch in ('"', "'"):
            quote = ch
        elif ch == '#':
            return line[:i]
        i += 1
    return line


CO_VARARGS = 0x04
CO_VARKEYWORDS = 0x08


def _detect_function_header(stripped_line):
    """'def foo(a, b=1, *args, **kwargs):' jaisi line se function ka naam aur
    apni param-list (text ke roop mein, jaisa signature mein likha hai) nikaalta
    hai. Yeh sirf DISPLAY ke liye hai (jaise if/elif ke liye condition text) —
    asli bound values (arguments) tracer ke 'call' event se aate hain, kyunki
    wahi jagah hai jahan Python ne already sab kuch bind kar diya hota hai."""
    m = FUNC_DEF_RE.match(stripped_line)
    if not m:
        return None, None
    name = m.group(1)
    raw_params = m.group(2).strip()
    if not raw_params:
        return name, []
    # top-level comma split — depth-aware taaki 'a, b=(1,2)' jaise default
    # values ke andar ka comma galti se param-boundary na ban jaaye
    params = []
    depth = 0
    current = ''
    for ch in raw_params:
        if ch in '([{':
            depth += 1
        elif ch in ')]}':
            depth -= 1
        if ch == ',' and depth == 0:
            params.append(current.strip())
            current = ''
        else:
            current += ch
    if current.strip():
        params.append(current.strip())
    return name, params


def _calls_user_function(cond_text, user_funcs):
    """True agar condition text ke andar kisi USER-defined function ki call hai (jaise `if g(n) > 0:`).
    Aisi condition ko dobara eval() karna galat hai: function dobara chal jaata (print/global side-effects double
    ho jaate), aur function ke andar ke frame ke locals mein dusre functions milte hi nahi (NameError -> None).
    Isliye uska result yahan nahi nikaalte — tracer agli executed line dekh ke baad mein tay karta hai."""
    if not user_funcs or not cond_text:
        return False
    for name in re.findall(r'([A-Za-z_]\w*)\s*\(', cond_text):
        if name in user_funcs:
            return True
    return False


def _block_body_end(source_lines, header_line, header_indent):
    """if/elif header ki APNI body ki aakhri line (1-indexed). Body = header ke neeche wali woh lines jinka indent
    header se zyada hai (blank/comment-only lines skip). Isse `else:`/`elif` ki body (bhi zyada indent) ko
    is branch ki body samajhne ki galti nahi hoti."""
    end = header_line
    for i in range(header_line, len(source_lines)):
        raw = source_lines[i]
        if _strip_py_comment(raw).strip() == '':
            continue
        if len(raw) - len(raw.lstrip()) <= header_indent:
            break
        end = i + 1
    return end


def _detect_block_header(stripped_line, local_vars, user_funcs=None):
    """Line ka text dekh ke bataata hai ki yeh if/elif/else header hai ya nahi,
    aur agar hai toh uska condition text + result (True/False) nikaal ke deta hai.
    condition ko current locals ke against re-eval karte hain — safe hai kyunki
    yeh wahi condition hai jo Python abhi-abhi khud evaluate kar chuka hai."""
    m = IF_RE.match(stripped_line)
    if m:
        cond_text = m.group(1).strip()
        if _calls_user_function(cond_text, user_funcs):
            return 'if', cond_text, None
        try:
            result = bool(eval(cond_text, {}, dict(local_vars)))
        except Exception:
            result = None
        return 'if', cond_text, result
    m = ELIF_RE.match(stripped_line)
    if m:
        cond_text = m.group(1).strip()
        if _calls_user_function(cond_text, user_funcs):
            return 'elif', cond_text, None
        try:
            result = bool(eval(cond_text, {}, dict(local_vars)))
        except Exception:
            result = None
        return 'elif', cond_text, result
    return None, None, None


def _blank_entry(line_no):
    """Default entry shape — sab fields yahan se shuru hote hain taaki poore
    execution_log mein schema consistent rahe (frontend ko guess nahi karna padta
    ki koi field kabhi missing toh nahi ho jaayegi)."""
    return {
        'line': line_no,
        'variables': {},
        'output': None,
        'error': None,
        'block_type': None,
        'condition': None,
        'condition_result': None,
        'iteration': None,     # 'for'/'while' ke andar hum kaunsi lap pe hain (1-indexed)
        'loop_var': None,      # 'for' loop ka iterator variable naam (jaise 'i')
        'loop_exit': False,    # True sirf loop ki AKHRI header-hit pe — jab loop khatam ho gaya
        'scope': None,         # kaunse function ke andar yeh line chal rahi hai (None = module-level)
        'call_depth': 0,       # nesting depth — 0 module-level, 1 pehli call ke andar, recursion pe badhta jaata hai
        'call_event': None,    # 'call' (function mein abhi-abhi entry hui) ya 'return' (abhi-abhi exit hui)
        'function_name': None, # def-line pe: jis function ka header hai; call/return pe: kaunsa function
        'parameters': None,    # def-line ka signature (param names, jaise likha gaya) — display ke liye
        'arguments': None,     # 'call' event pe actual BOUND values — {param_name: value}
        'return_value': None,  # 'return' event pe function ne kya return kiya
    }


def _find_else_blocks(source_lines):
    """'else:' line ke apne body ka koi bytecode/line-event nahi hota CPython mein
    (sirf uske andar ki lines chalti hain) — isliye settrace kabhi 'else:' line
    khud hit nahi karega. Yahan hum static source scan karke pehle se pata kar lete
    hain ki kaunsi 'else:' lines kaunse body-range (start,end,indent) ko cover
    karti hain, taaki baad mein synthetically unki entry inject kar sakein jab
    unka body actually execute ho."""
    blocks = {}
    n = len(source_lines)
    for i, raw in enumerate(source_lines):
        if _strip_py_comment(raw).strip() != 'else:':
            continue
        header_line = i + 1
        header_indent = len(raw) - len(raw.lstrip())
        body_start = header_line + 1
        body_end = header_line
        j = i + 1
        while j < n:
            line = source_lines[j]
            if _strip_py_comment(line).strip() == '':
                j += 1
                continue
            indent = len(line) - len(line.lstrip())
            if indent > header_indent:
                body_end = j + 1
                j += 1
            else:
                break
        if body_end >= body_start:
            blocks[header_line] = (body_start, body_end)
    return blocks


def _inject_else_entries(execution_log, source_lines):
    """Jahan bhi log mein kisi else-block ke body ki pehli executed line milti hai,
    uske theek pehle synthetic 'else:' header entry daal do — taaki frontend ko
    else branch "taken" hone ka bhi ek connector/highlight moment mile."""
    else_blocks = _find_else_blocks(source_lines)
    if not else_blocks:
        return execution_log

    inserted = set()
    result = []
    for entry in execution_log:
        line_no = entry['line']
        for header_line, (body_start, body_end) in else_blocks.items():
            if header_line in inserted:
                continue
            if body_start <= line_no <= body_end:
                inserted.add(header_line)
                synthetic = _blank_entry(header_line)
                synthetic['variables'] = dict(entry['variables'])
                synthetic['block_type'] = 'else'
                synthetic['condition_result'] = True
                synthetic['iteration'] = entry.get('iteration')  # agar yeh else kisi loop ke andar hai, lap number carry karo
                result.append(synthetic)
                break
        result.append(entry)
    return result


def _friendly_error(exc_type, exc_value):
    """Turns a Python error into a short, simple sentence a beginner can understand."""
    name = getattr(exc_type, '__name__', str(exc_type))
    text = str(exc_value)
    if name == 'ZeroDivisionError':
        return "You cannot divide by zero. Change the number you are dividing by."
    if name == 'NameError':
        return f"{text.split(' is not defined')[0].replace('name ', '', 1)} is used here, but it has no value yet. Give it a value on an earlier line first."
    if name == 'TypeError':
        return f"These values do not work together (for example, adding a number to text). Details: {text}"
    if name == 'ValueError':
        return f"A value has the right type but a wrong content. Details: {text}"
    if name == 'IndexError':
        return "You asked for a position that does not exist in the list."
    if name == 'KeyError':
        return f"The key {text} was not found."
    if name == 'AttributeError':
        return f"This item does not have what you asked for. Details: {text}"
    if name == 'RecursionError':
        return "The function keeps calling itself and never stops. Add a way for it to stop."
    if name == 'OverflowError':
        return "The number is too big to handle."
    if name == 'UnboundLocalError':
        return "A variable is used before it was given a value inside this function."
    return f"Something went wrong ({name}): {text}"


def _friendly_syntax_error(msg):
    """Short, simple explanation for common syntax problems."""
    m = (msg or '').lower()
    if 'invalid syntax' in m:
        return "This line is not written correctly. Check for typing mistakes."
    if 'was never closed' in m or 'unexpected eof' in m:
        return "A bracket or quote was opened but never closed."
    if 'unterminated string' in m:
        return "A piece of text is missing its closing quote."
    if 'indent' in m:
        return "The spaces at the start of this line are wrong. Check the indentation."
    if "expected ':'" in m:
        return "A colon ':' is missing at the end of this line."
    if 'unmatched' in m:
        return "There is an extra closing bracket."
    return f"This line is not written correctly. Details: {msg}"


def _get_top_level_tree(source_lines):
    """ast.parse() ek hi syntax error pe PURA file fail kar deta hai — chahe error
    kahin bhi ho, uske baad ka saara (valid) code bhi unreachable ho jaata hai
    (jaise akela 'x=' chhod dena poore trace ko todh deta tha).

    Fix: ek sanitized copy pe kaam karte hain jahan jo bhi line syntax error de
    rahi hai, use temporarily same-indent 'pass' se replace karke dobara parse
    try karte hain — jab tak poora file parse na ho jaaye. Yeh SIRF top-level
    statement-boundaries (tree.body) nikaalne ke liye hai.

    Asli compile() ab bhi niche waale loop mein ORIGINAL (un-sanitized)
    source_lines se hota hai, isliye us broken line ka असली syntax error
    pehle jaisa hi us statement ki apni entry mein sahi se report hoga —
    bas ab uske baad ka code bhi chalega."""
    working_lines = list(source_lines)
    max_attempts = len(source_lines) + 5
    for _ in range(max_attempts):
        candidate = '\n'.join(working_lines)
        try:
            return ast.parse(candidate)
        except SyntaxError as e:
            line_no = e.lineno or 1
            if line_no < 1 or line_no > len(working_lines):
                return None
            bad_line = working_lines[line_no - 1]
            indent = len(bad_line) - len(bad_line.lstrip())
            replacement = (' ' * indent) + 'pass'
            if working_lines[line_no - 1] == replacement:
                # 'pass' laga ke bhi fail ho raha hai (jaise koi mismatched
                # bracket/indent issue) — is line ko blank karke aage badho
                working_lines[line_no - 1] = ''
            else:
                working_lines[line_no - 1] = replacement
    return None


def _collect_global_decls(tree):
    """Har function ke andar jo `global x` declare hue hain unka map: {func_name: {x, ...}}.
    Python function ke f_locals mein `global` naam kabhi nahi aate (woh module ke globals mein
    rehte hain), isliye `counter = counter + 1` jaisi line ke baad entry['variables'] mein
    `counter` gayab rehta tha aur frontend ko uski nayi value milti hi nahi thi. Yeh map
    finalize() ko batata hai ki kin globals ko function-frame ki entry mein bhi bhejna hai.
    Nested def/class/lambda ki apni `global` declarations unhi ke function ke liye gino jaati
    hain (woh alag FunctionDef ke roop mein walk mein khud aayengi)."""
    decls = {}
    if tree is None:
        return decls
    scope_nodes = (ast.FunctionDef, ast.AsyncFunctionDef, ast.ClassDef, ast.Lambda)
    for node in ast.walk(tree):
        if not isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)):
            continue
        names = set()
        stack = list(node.body)
        while stack:
            n = stack.pop()
            if isinstance(n, ast.Global):
                names.update(n.names)
            if isinstance(n, scope_nodes):
                continue
            stack.extend(ast.iter_child_nodes(n))
        if names:
            decls.setdefault(node.name, set()).update(names)
    return decls


def run_traced_code(code_string):
    execution_log = []
    source_lines = code_string.split('\n')
    namespace = {}
    real_stdout = sys.stdout

    tree = _get_top_level_tree(source_lines)
    if tree is None:
        entry = _blank_entry(1)
        entry['error'] = "Syntax error: the code could not be read. Check it for typing mistakes."
        return [entry]

    global_decls = _collect_global_decls(tree)
    user_funcs = {n.name for n in ast.walk(tree) if isinstance(n, (ast.FunctionDef, ast.AsyncFunctionDef))}

    for stmt in tree.body:
        start = stmt.lineno
        end = getattr(stmt, 'end_lineno', start)

        # NOTE: loop-tracking (iteration count, loop_exit) PEHLE sirf top-level statement
        # ke liye special-cased tha — is wajah se function ke ANDAR koi for/while hota
        # toh uska iteration/loop_exit bilkul track nahi hota tha. Ab yeh tracer ke andar
        # generic per-frame "loop_stack" se handle hota hai (niche dekho), jo har frame
        # (module ya kisi bhi function call) ke apne loops ko regex + indentation se
        # dynamically detect karta hai — is-loop AST check ki ab zaroorat nahi.

        # source ko itni blank lines se PAD karte hain ki compiled code ke line
        # numbers original file ke line numbers se seedha match karein — isse
        # tracer aur exception traceback dono mein koi offset math nahi karna padta
        padded_src = ('\n' * (start - 1)) + '\n'.join(source_lines[start - 1:end])

        try:
            compiled = compile(padded_src, '<orion>', 'exec')
        except SyntaxError as e:
            entry = _blank_entry(e.lineno or start)
            entry['error'] = f"Syntax error on line {e.lineno or start}: {_friendly_syntax_error(e.msg)}"
            execution_log.append(entry)
            continue

        captured_output = io.StringIO()
        seen_offset = [0]

        # ---- function-call machinery ----
        # PEHLE (v2): pending single global slot tha — sirf EK line "pending" reh sakti thi.
        # Nested/recursive calls mein yeh mix ho jaata (inner function ki locals outer ki
        # pending entry pe chadh jaati). FIX: har active frame (module + har function call)
        # ka apna ALAG pending-slot hai, frame ki id() se keyed — isliye ek frame ki entry
        # dusre frame ke 'line' event se kabhi touch nahi hoti.
        frame_pending = {}     # id(frame) -> abhi finalize hone waali entry (ya None)
        frame_meta = {}        # id(frame) -> {'name','call_line','parameters','arguments','depth'} (sirf function frames ke liye)
        call_stack = []        # active function-frame ids, nesting order mein
        seen_first_line = set()  # kis frame ki pehli 'line' entry pe already call-info attach ho chuki
        pending_cond = {}      # id(frame) -> (entry, header_line, header_indent): `if g(n) > 0:` jaisi condition (user-function call)
                               # jiska result abhi unknown hai — frame ki AGLI executed line se tay hota hai
                               # (value = (entry, header_line, body_end_line); agli line body ke andar => True)
        exc_seen = set()       # kis frame se ek exception guzar chuki (taaki uska 'return' event
                                # asli return na samjha jaaye — CPython exception-unwind pe bhi
                                # 'return' event fire karta hai, arg=None ke saath)
        error_state = {'captured': False, 'message': None, 'fid': None}
        module_frame_id = [None]

        # ---- generic per-frame loop tracking (for/while, kahin bhi ho — module-level
        # ya kisi function ke andar, nested bhi) ----
        # loop_stack[fid] = active loop-contexts is FRAME ke andar, outermost->innermost
        # (indentation se track hota hai ki kab ek loop "khatam" hui — jab koi line
        # loop-header se kam-ya-barabar indent pe aa jaaye aur woh header ka re-hit na ho)
        loop_stack = {}
        header_entries = {}    # (fid, line_no) -> is header ki ab tak ki saari entries (loop_exit marking ke liye)

        def conclude_loop(ctx):
            # is loop ki AKHRI dekhi gayi header-entry ko loop_exit mark karo — matlab
            # yehi hit thi jab loop ne khud ko khatam kiya (condition false ho gayi /
            # iterator exhaust ho gaya)
            entries = header_entries.get((ctx['fid'], ctx['line']))
            if entries:
                entries[-1]['loop_exit'] = True

        def apply_loop_tracking(entry, frame, fid, line_no, indent, stripped):
            """Current line agar for/while header hai toh naya lap shuru/re-hit register
            karta hai; nahi toh agar hum kisi active loop ke body ke andar hain toh uska
            current iteration-number entry pe tag kar deta hai. Return: True agar is line
            ko loop-header ki tarah treat kiya (entry['block_type'] already set), False agar
            caller ko apna normal block_type detection (if/elif/def/return) chalana chahiye."""
            stack = loop_stack.setdefault(fid, [])
            # pehle: jo bhi loop is line ki wajah se "khatam" ho chuki (hum uske header
            # se kam-ya-barabar indent pe aa gaye, aur yeh us header ka re-hit nahi hai)
            while stack and line_no != stack[-1]['line'] and indent <= stack[-1]['indent']:
                conclude_loop(stack.pop())

            for_m = FOR_RE.match(stripped)
            while_m = WHILE_RE.match(stripped) if not for_m else None
            if for_m or while_m:
                if stack and stack[-1]['line'] == line_no:
                    # isi loop ka agla lap (ya exit-check) — same context reuse karo
                    ctx = stack[-1]
                    ctx['count'] += 1
                else:
                    kind = 'for' if for_m else 'while'
                    target = for_m.group(1).strip() if for_m else while_m.group(1).strip()
                    ctx = {'fid': fid, 'line': line_no, 'indent': indent, 'kind': kind,
                           'target': target, 'count': 1}
                    stack.append(ctx)
                entry['block_type'] = ctx['kind']
                entry['iteration'] = ctx['count']
                if ctx['kind'] == 'for':
                    entry['loop_var'] = ctx['target']
                else:
                    entry['condition'] = ctx['target']
                    try:
                        entry['condition_result'] = bool(eval(ctx['target'], {}, dict(frame.f_locals)))
                    except Exception:
                        entry['condition_result'] = None
                header_entries.setdefault((fid, line_no), []).append(entry)
                return True
            elif stack:
                # kisi active loop ke body ke andar ek normal line — sirf iteration tag karo
                entry['iteration'] = stack[-1]['count']
            return False

        def get_new_output():
            val = captured_output.getvalue()
            new_text = val[seen_offset[0]:]
            seen_offset[0] = len(val)
            return new_text

        appended_ids = set()  # id(entry) for every entry already placed into execution_log —
                               # lets finalize() below tell "already positioned, just fill it in"
                               # apart from "never positioned yet, append it now" without a second
                               # field on the entry dict itself (which goes straight to the frontend).

        def record_pending(fid, entry, defer=False):
            # CS-8.1 fix: reserve this entry's position in `execution_log` at the real
            # chronological moment its line actually starts executing, rather than later when
            # finalize() below eventually fills it in — appending only at finalize-time let an
            # outer frame's entry, paused mid-statement waiting on a nested call, land in the log
            # AFTER that nested call's own entries even though the outer statement plainly started
            # first. That was the original bug: `doubled = add(x, x)` (a call on its own line,
            # followed later by a separate `return final`) showed `add` before `process` before
            # `calculate` — backwards.
            #
            # `defer=True` is the deliberate exception, for a line that is itself a `return`
            # statement. Unlike an ordinary line, a return line's OWN significance — the frame
            # actually returning — cannot happen until everything nested inside its expression
            # (e.g. `return n * fact(n - 1)`) has fully finished. If we reserved its slot at
            # 'line'-event time (before that nested call even runs, since Python fires 'line'
            # before evaluating the statement's expression) it would land in the log BEFORE the
            # recursive call it depends on — one call too early, the mirror image of the original
            # bug. Deferring it back to finalize-time (this function's caller passes the frame's
            # OWN entry back in once the 'return' trace event actually fires) places it at the
            # point it actually completes, after any nested calls the return expression made.
            frame_pending[fid] = entry
            if not defer:
                execution_log.append(entry)
                appended_ids.add(id(entry))

        def finalize(frame):
            fid = id(frame)
            entry = frame_pending.get(fid)
            if entry is None:
                return
            entry['variables'] = {k: v for k, v in frame.f_locals.items() if not k.startswith('__')}
            # `global x` wale naam function ke f_locals mein nahi hote — unki asli (module-level)
            # value frame ke f_globals se is entry mein bhi daalo, taaki `x = x + 1` ke baad
            # frontend ko global x ki nayi value mile (alag local box nahi, wahi global box update ho).
            gnames = global_decls.get(frame.f_code.co_name)
            if gnames:
                for g in gnames:
                    if g in frame.f_globals and not g.startswith('__'):
                        entry['variables'][g] = frame.f_globals[g]
            new_output = get_new_output()
            entry['output'] = new_output.strip() if new_output.strip() else None
            # a deferred (return-line) entry has never been appended — do it now, at the point
            # it's actually known to be complete. A non-deferred entry is already sitting in
            # execution_log at its earlier, correct position; just update it in place.
            if id(entry) not in appended_ids:
                execution_log.append(entry)
                appended_ids.add(id(entry))
            frame_pending[fid] = None

        def build_call_meta(frame):
            code = frame.f_code
            argcount = code.co_argcount
            kwonly = code.co_kwonlyargcount
            varnames = code.co_varnames
            param_names = list(varnames[:argcount + kwonly])
            idx = argcount + kwonly
            if code.co_flags & CO_VARARGS:
                param_names.append('*' + varnames[idx])
                idx += 1
            if code.co_flags & CO_VARKEYWORDS:
                param_names.append('**' + varnames[idx])
                idx += 1
            arguments = {}
            for pname in param_names:
                key = pname.lstrip('*')
                if key in frame.f_locals:
                    arguments[key] = frame.f_locals[key]
            call_line = frame.f_back.f_lineno if frame.f_back is not None else start
            return {
                'name': code.co_name,
                'call_line': call_line,
                'parameters': param_names,
                'arguments': arguments,
                'depth': len(call_stack) + 1,
            }

        def tracer(frame, event, arg):
            if frame.f_code.co_filename != '<orion>':
                return tracer
            fid = id(frame)
            is_module_frame = (frame.f_code.co_name == '<module>')

            if event == 'call':
                if is_module_frame:
                    if module_frame_id[0] is None:
                        module_frame_id[0] = fid
                else:
                    frame_meta[fid] = build_call_meta(frame)
                    call_stack.append(fid)
                return tracer

            if event == 'exception':
                exc_seen.add(fid)
                if not error_state['captured']:
                    exc_type, exc_value, exc_tb = arg
                    error_state['captured'] = True
                    meta = frame_meta.get(fid)
                    if meta is not None:
                        # function-scope error — naam bhi bata do, taaki frontend
                        # "Error in function 'divide' on line 2: ..." jaisa dikha sake
                        error_state['message'] = f"Error in function '{meta['name']}' on line {frame.f_lineno}: {_friendly_error(exc_type, exc_value)}"
                    else:
                        error_state['message'] = f"Error on line {frame.f_lineno}: {_friendly_error(exc_type, exc_value)}"
                    error_state['fid'] = fid
                return tracer

            if event == 'line':
                # pehle isi FRAME ki purani pending line finalize karo (dusre frames ki
                # pending untouched rehti hai — woh ek call ke beech mein "paused" hain)
                finalize(frame)
                line_no = frame.f_lineno
                # pichli if/elif header (jisme user-function call thi) ka result: agli executed line uski body
                # (zyada indent, neeche) mein hai => True, warna (elif/else/dedent) => False.
                pc = pending_cond.pop(fid, None)
                if pc is not None and 0 <= line_no - 1 < len(source_lines):
                    pc_entry, pc_line, pc_end = pc
                    pc_entry['condition_result'] = bool(pc_line < line_no <= pc_end)
                if 0 <= line_no - 1 < len(source_lines):
                    raw_line = source_lines[line_no - 1]
                    stripped = _strip_py_comment(raw_line).strip()
                    if stripped != '':
                        entry = _blank_entry(line_no)
                        meta = frame_meta.get(fid)
                        if meta is not None:
                            entry['scope'] = meta['name']
                            entry['function_name'] = meta['name']
                            entry['call_depth'] = meta['depth']

                        if is_module_frame and module_frame_id[0] is None:
                            module_frame_id[0] = fid

                        handled_as_loop = apply_loop_tracking(entry, frame, fid, line_no, len(raw_line) - len(raw_line.lstrip()), stripped)
                        if not handled_as_loop:
                            block_type, condition, condition_result = _detect_block_header(stripped, frame.f_locals, user_funcs)
                            if block_type is None:
                                fname, fparams = _detect_function_header(stripped)
                                if fname is not None:
                                    block_type = 'function_def'
                                    # yeh line ek NAYA function define kar rahi hai — chahe
                                    # yeh kisi outer function ke andar (nested def) ho, iska
                                    # function_name hamesha JISKO define kiya ja raha hai wahi
                                    # hona chahiye, na ki enclosing scope ka naam (woh 'scope'
                                    # field mein already alag se maujood hai)
                                    entry['function_name'] = fname
                                    entry['parameters'] = fparams
                                elif RETURN_RE.match(stripped):
                                    block_type = 'return'
                            entry['block_type'] = block_type
                            entry['condition'] = condition
                            entry['condition_result'] = condition_result
                            if block_type in ('if', 'elif') and condition_result is None and _calls_user_function(condition, user_funcs):
                                pending_cond[fid] = (entry, line_no, _block_body_end(source_lines, line_no, len(raw_line) - len(raw_line.lstrip())))

                        # is frame ki YEH PEHLI line hai — call-info (params jo signature se
                        # nahi mile, aur asli bound arguments) yahan attach karo
                        if meta is not None and fid not in seen_first_line:
                            entry['call_event'] = 'call'
                            entry['parameters'] = entry['parameters'] or meta['parameters']
                            entry['arguments'] = meta['arguments']
                            seen_first_line.add(fid)

                        # a `return` line's own moment of completion is its frame's 'return'
                        # trace event, not this 'line' event — Python fires 'line' before
                        # evaluating the statement, so a nested call inside the return expression
                        # itself (e.g. `return n * fact(n - 1)`) hasn't happened yet. Deferring
                        # here means this entry's array position gets fixed later, when the
                        # 'return' event handler below calls finalize() on it (after any such
                        # nested call has fully finished) — see record_pending's own comment.
                        #
                        # Excluded: a frame's OWN first line, even when it textually is also a
                        # return (a single-line body like `return n * n`). That line's `call_event`
                        # is 'call' right now — it's this frame BEING ENTERED, which (like any
                        # other call) must be positioned immediately, not held back. It only turns
                        # into 'call+return' later on the frame's actual return, without ever being
                        # re-deferred (the entry is already sitting at its immediate position).
                        is_return_line = entry.get('block_type') == 'return' and entry.get('call_event') != 'call'
                        record_pending(fid, entry, defer=is_return_line)
                return tracer

            if event == 'return':
                pc_ret = pending_cond.pop(fid, None)
                if pc_ret is not None and pc_ret[0].get('condition_result') is None and fid not in exc_seen:
                    pc_ret[0]['condition_result'] = False  # header ke baad koi body-line nahi chali (function/module khatam)
                meta = frame_meta.get(fid)
                unwinding = fid in exc_seen
                entry = frame_pending.get(fid)
                if unwinding:
                    if entry is None:
                        entry = _blank_entry(frame.f_lineno)
                        if meta is not None:
                            entry['scope'] = meta['name']
                            entry['function_name'] = meta['name']
                            entry['call_depth'] = meta['depth']
                        record_pending(fid, entry)
                    if error_state['message'] is not None:
                        # pehle sirf origin-frame (error_state['fid'] == fid) ko error milta tha —
                        # isse jab exception ek nested call se upar unwind hoti thi (middle/outer
                        # frames, ya module-level call-site line), un sabki entries bilkul silently
                        # "successful" dikhti thi (na error, na koi indication). Ab har frame jo isi
                        # exception ki wajah se unwind ho rahi hai (unwinding == True) usi propagating
                        # message ko apni entry pe bhi le leta hai.
                        entry['error'] = error_state['message']
                    finalize(frame)
                else:
                    if not is_module_frame:
                        if entry is None:
                            entry = _blank_entry(frame.f_lineno)
                            if meta is not None:
                                entry['scope'] = meta['name']
                                entry['function_name'] = meta['name']
                                entry['call_depth'] = meta['depth']
                            record_pending(fid, entry)
                        # single-line function body (jaise 'return n * n') mein 'call'
                        # aur 'return' EK hi entry pe fire hote hain — dono signal khona
                        # nahi chahiye, isliye merge-label use karte hain
                        entry['call_event'] = 'call+return' if entry.get('call_event') == 'call' else 'return'
                        entry['return_value'] = arg
                    finalize(frame)

                if not is_module_frame:
                    if call_stack and call_stack[-1] == fid:
                        call_stack.pop()
                    frame_meta.pop(fid, None)
                    seen_first_line.discard(fid)
                # is frame ke andar jo bhi loops abhi tak "open" reh gaye (jaise loop
                # function ki AKHRI statement thi, koi trailing dedented line nahi aayi
                # jisse woh naturally conclude hota) — unhe yahan finalize karo
                for ctx in loop_stack.pop(fid, []):
                    conclude_loop(ctx)
                frame_pending.pop(fid, None)
                exc_seen.discard(fid)
                return tracer

            return tracer

        sys.stdout = captured_output
        sys.settrace(tracer)
        error_message = None
        error_line = start

        try:
            exec(compiled, namespace)
            sys.settrace(None)
        except Exception as e:
            sys.settrace(None)
            # normal path: error_state ne tracer ke 'exception' event mein hi sahi
            # frame/line pe error attach kar diya hai (module ya kisi bhi nested function
            # scope pe — dono handle ho jaate hain 'return' event ke unwind-branch se).
            # Yeh fallback sirf tab chalta hai jab kisi wajah se tracer error capture na kar paaya.
            if not error_state['captured']:
                tb = e.__traceback__
                while tb:
                    if tb.tb_frame.f_code.co_filename == '<orion>':
                        error_line = tb.tb_lineno
                    tb = tb.tb_next
                error_message = f"Error on line {error_line}: {_friendly_error(type(e), e)}"
        finally:
            sys.stdout = real_stdout

        if error_message:
            entry = _blank_entry(error_line)
            entry['variables'] = {k: v for k, v in namespace.items() if not k.startswith('__')}
            entry['error'] = error_message
            execution_log.append(entry)

    return _inject_else_entries(execution_log, source_lines)


# ---- TEST ----
if __name__ == "__main__":
    code = """a = 10
b = 3
if a > 5:
    c = a + b
elif a > 0:
    c = 1
else:
    c = -1
print(c)
d = 100
print(d)"""
    for entry in run_traced_code(code):
        print(entry)

    print("\n--- else-branch test ---")
    code2 = """a = 2
if a > 5:
    c = 1
else:
    c = 2
print(c)"""
    for entry in run_traced_code(code2):
        print(entry)

    print("\n--- error resilience test (error inside if-block) ---")
    code3 = """a = 5
b = 0
if a > 0:
    c = a / b
d = 100
print(d)"""
    for entry in run_traced_code(code3):
        print(entry)

    print("\n--- for-loop test ---")
    code4 = """total = 0
for i in range(3):
    total = total + i
print(total)"""
    for entry in run_traced_code(code4):
        print(entry)

    print("\n--- while-loop test ---")
    code5 = """n = 3
result = 1
while n > 0:
    result = result * n
    n = n - 1
print(result)"""
    for entry in run_traced_code(code5):
        print(entry)

    print("\n--- if INSIDE for-loop test ---")
    code6 = """evens = 0
for i in range(4):
    if i % 2 == 0:
        evens = evens + 1
print(evens)"""
    for entry in run_traced_code(code6):
        print(entry)

    print("\n--- global inside function test ---")
    code7 = """counter = 0
def bump():
    global counter
    counter = counter + 1
    return counter
bump()
bump()
print(counter)"""
    for entry in run_traced_code(code7):
        print(entry)