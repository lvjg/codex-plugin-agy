(function (root) {
  "use strict";

  const FILE_ICON_SVG =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/></svg>';
  const EXT_LINK_SVG =
    '<svg class="md-link-ico" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round"><path d="M6.5 3.5h-2a1.5 1.5 0 0 0-1.5 1.5v6.5A1.5 1.5 0 0 0 4.5 13H11a1.5 1.5 0 0 0 1.5-1.5v-2"/><path d="M9.5 3H13v3.5"/><path d="M13 3 7.5 8.5"/></svg>';

  function esc(str) {
    return String(str ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  // ── Self-Contained Zero-Dependency LaTeX -> Native MathML Core Compiler ──
  const TEX_GREEK = {
    alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ϵ", varepsilon: "ε",
    zeta: "ζ", eta: "η", theta: "θ", vartheta: "ϑ", iota: "ι", kappa: "κ",
    lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", pi: "π", varpi: "ϖ",
    rho: "ρ", varrho: "ϱ", sigma: "σ", varsigma: "ς", tau: "τ", upsilon: "υ",
    phi: "ϕ", varphi: "φ", chi: "χ", psi: "ψ", omega: "ω",
    Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ",
    Pi: "Π", Sigma: "Σ", Upsilon: "Υ", Phi: "Φ", Psi: "Ψ", Omega: "Ω"
  };

  const TEX_BIG_OPS = {
    sum: "∑", prod: "∏", coprod: "∐",
    int: "∫", iint: "∬", iiint: "∭", oint: "∮",
    bigcup: "⋃", bigcap: "⋂", bigvee: "⋁", bigwedge: "⋀",
    bigoplus: "⨁", bigotimes: "⨂", bigsqcup: "⨆"
  };

  const TEX_LIMIT_FUNCS = new Set([
    "lim", "limsup", "liminf", "max", "min", "sup", "inf", "argmax", "argmin", "det", "Pr"
  ]);

  const TEX_UPRIGHT_FUNCS = new Set([
    "sin", "cos", "tan", "cot", "sec", "csc", "arcsin", "arccos", "arctan",
    "sinh", "cosh", "tanh", "coth", "log", "ln", "lg", "exp", "deg", "dim",
    "hom", "ker", "gcd", "lcm", "mod", "bmod", "arg"
  ]);

  const TEX_SYMBOLS = {
    times: "×", div: "÷", cdot: "·", cdots: "⋯", ldots: "…", dots: "…",
    vdots: "⋮", ddots: "⋱", pm: "±", mp: "∓", ast: "∗", star: "⋆",
    circ: "∘", bullet: "•", oplus: "⊕", otimes: "⊗", odot: "⊙",
    setminus: "∖", smallsetminus: "∖",
    land: "∧", wedge: "∧", lor: "∨", vee: "∨", lnot: "¬", neg: "¬",
    cap: "∩", cup: "∪", sqcap: "⊓", sqcup: "⊔",
    in: "∈", notin: "∉", ni: "∋",
    subset: "⊂", supset: "⊃", subseteq: "⊆", supseteq: "⊇",
    nsubseteq: "⊈", subsetneq: "⊊", supsetneq: "⊋",
    emptyset: "∅", varnothing: "∅", forall: "∀", exists: "∃", nexists: "∄",
    le: "≤", leq: "≤", leqslant: "⩽", ge: "≥", geq: "≥", geqslant: "⩾",
    ll: "≪", gg: "≫", ne: "≠", neq: "≠",
    approx: "≈", equiv: "≡", sim: "∼", simeq: "≃", cong: "≅", propto: "∝",
    mid: "∣", nmid: "∤", parallel: "∥", perp: "⊥",
    models: "⊨", vdash: "⊢", dashv: "⊣",
    to: "→", rightarrow: "→", leftarrow: "←", gets: "←", leftrightarrow: "↔",
    mapsto: "↦", longrightarrow: "⟶", longleftarrow: "⟵", longleftrightarrow: "⟷",
    Rightarrow: "⇒", Leftarrow: "⇐", Leftrightarrow: "⇔",
    implies: "⟹", impliedby: "⟸", iff: "⟺",
    uparrow: "↑", downarrow: "↓", updownarrow: "↕",
    infty: "∞", partial: "∂", nabla: "∇", hbar: "ℏ", ell: "ℓ",
    aleph: "ℵ", Re: "ℜ", Im: "ℑ", angle: "∠", triangle: "△",
    square: "□", dagger: "†", ddagger: "‡", prime: "′",
    top: "⊤", bot: "⊥", checkmark: "✓",
    langle: "⟨", rangle: "⟩", lfloor: "⌊", rfloor: "⌋", lceil: "⌈", rceil: "⌉",
    vert: "|", Vert: "‖", backslash: "\\",
    "%": "%", "_": "_", "&": "&", "#": "#", "$": "$", "{": "{", "}": "}", "|": "‖"
  };

  const TEX_SPACES = {
    ",": "0.167em", ":": "0.222em", ">": "0.222em", ";": "0.278em",
    "!": "-0.167em", " ": "0.25em", quad: "1em", qquad: "2em"
  };

  const TEX_ACCENTS = {
    hat: "^", widehat: "^", bar: "¯", overline: "¯",
    tilde: "~", widetilde: "~", vec: "→", dot: "˙", ddot: "¨",
    check: "ˇ", breve: "˘", acute: "´", grave: "`"
  };

  const TEX_DELIM_SIZE_CMDS = new Set([
    "big", "Big", "bigg", "Bigg",
    "bigl", "bigr", "Bigl", "Bigr", "biggl", "biggr", "Biggl", "Biggr",
    "bigm", "Bigm", "biggm", "Biggm"
  ]);

  const TEX_BLACKBOARD = {
    "0": "𝟘", "1": "𝟙", "2": "𝟚", "3": "𝟛", "4": "𝟜",
    "5": "𝟝", "6": "𝟞", "7": "𝟟", "8": "𝟠", "9": "𝟡",
    A: "𝔸", B: "𝔹", C: "ℂ", D: "𝔻", E: "𝔼", F: "𝔽", G: "𝔾", H: "ℍ",
    I: "𝕀", J: "𝕁", K: "𝕂", L: "𝕃", M: "𝕄", N: "ℕ", O: "𝕆", P: "ℙ",
    Q: "ℚ", R: "ℝ", S: "𝕊", T: "𝕋", U: "𝕌", V: "𝕍", W: "𝕎", X: "𝕏",
    Y: "𝕐", Z: "ℤ", k: "𝕜"
  };

  const TEX_CALLIGRAPHIC = {
    A: "𝒜", B: "ℬ", C: "𝒞", D: "𝒟", E: "ℰ", F: "ℱ", G: "𝒢", H: "ℋ",
    I: "ℐ", J: "𝒥", K: "𝒦", L: "ℒ", M: "ℳ", N: "𝒩", O: "𝒪", P: "𝒫",
    Q: "𝒬", R: "ℛ", S: "𝒮", T: "𝒯", U: "𝒰", V: "𝒱", W: "𝒲", X: "𝒳",
    Y: "𝒴", Z: "𝒵"
  };

  const TEX_TEXT_ARG_CMDS = new Set(["text", "textrm", "textup", "textbf", "textit", "texttt", "mbox", "hbox", "operatorname"]);

  function mapBlackboard(str) {
    return Array.from(str, (ch) => TEX_BLACKBOARD[ch] || ch).join("");
  }

  function mapCalligraphic(str) {
    return Array.from(str, (ch) => TEX_CALLIGRAPHIC[ch] || ch).join("");
  }

  function readBracedRaw(src, startIdx) {
    let i = startIdx;
    while (i < src.length && /\s/.test(src[i])) i += 1;
    if (src[i] !== "{") return null;
    i += 1;
    let depth = 1;
    let out = "";
    while (i < src.length && depth > 0) {
      const ch = src[i];
      if (ch === "\\" && i + 1 < src.length) {
        const next = src[i + 1];
        if (next === "{" || next === "}" || next === "\\" || next === "_" || next === "%" || next === "&" || next === "#") {
          out += next;
          i += 2;
          continue;
        }
      }
      if (ch === "{") depth += 1;
      else if (ch === "}") {
        depth -= 1;
        if (depth === 0) {
          i += 1;
          break;
        }
      }
      out += ch;
      i += 1;
    }
    return { text: out, nextIndex: i };
  }

  function tokenizeTex(src) {
    const tokens = [];
    let i = 0;
    const len = src.length;
    while (i < len) {
      const ch = src[i];
      if (/\s/.test(ch)) { i += 1; continue; }
      if (ch === "%") {
        while (i < len && src[i] !== "\n") i += 1;
        continue;
      }
      if (ch === "\\") {
        if (i + 1 >= len) { i += 1; break; }
        const next = src[i + 1];
        if (next === "\\") {
          tokens.push({ type: "nl" });
          i += 2;
          continue;
        }
        if (/[a-zA-Z]/.test(next)) {
          let j = i + 1;
          while (j < len && /[a-zA-Z]/.test(src[j])) j += 1;
          const name = src.slice(i + 1, j);
          if (TEX_TEXT_ARG_CMDS.has(name)) {
            const raw = readBracedRaw(src, j);
            if (raw) {
              tokens.push({ type: "textcmd", name, value: raw.text });
              i = raw.nextIndex;
              continue;
            }
          }
          tokens.push({ type: "cmd", name });
          i = j;
          continue;
        }
        tokens.push({ type: "cmd", name: next });
        i += 2;
        continue;
      }
      if (ch === "{") { tokens.push({ type: "lbrace" }); i += 1; continue; }
      if (ch === "}") { tokens.push({ type: "rbrace" }); i += 1; continue; }
      if (ch === "^") { tokens.push({ type: "sup" }); i += 1; continue; }
      if (ch === "_") { tokens.push({ type: "sub" }); i += 1; continue; }
      if (ch === "&") { tokens.push({ type: "amp" }); i += 1; continue; }
      if (ch === "'") {
        let count = 0;
        while (i < len && src[i] === "'") { count += 1; i += 1; }
        tokens.push({ type: "prime", count });
        continue;
      }
      if (/[0-9]/.test(ch)) {
        let j = i + 1;
        while (j < len && /[0-9.]/.test(src[j])) j += 1;
        tokens.push({ type: "num", value: src.slice(i, j) });
        i = j;
        continue;
      }
      if (/[a-zA-Z]/.test(ch)) {
        tokens.push({ type: "letter", value: ch });
        i += 1;
        continue;
      }
      if (ch.charCodeAt(0) > 127) {
        let j = i + 1;
        while (j < len && src.charCodeAt(j) > 127) j += 1;
        tokens.push({ type: "unicode", value: src.slice(i, j) });
        i = j;
        continue;
      }
      tokens.push({ type: "op", value: ch });
      i += 1;
    }
    return tokens;
  }

  function renderLatexToMathML(tex, { display = false } = {}) {
    const src = String(tex ?? "").trim();
    if (!src) return "";
    const tokens = tokenizeTex(src);
    let pos = 0;
    const MAX_DEPTH = 32;

    const peek = () => tokens[pos] || null;
    const take = () => tokens[pos++] || null;

    function readDelim() {
      const t = take();
      if (!t) return "";
      if (t.type === "op") return t.value === "." ? "" : t.value;
      if (t.type === "cmd") {
        if (t.name === "{" || t.name === "}") return t.name;
        if (t.name === "|" || t.name === "Vert") return "‖";
        if (t.name === "vert") return "|";
        return TEX_SYMBOLS[t.name] || "";
      }
      return "";
    }

    function readPlainGroupText() {
      const t = peek();
      if (!t) return "";
      if (t.type === "lbrace") {
        take();
        let out = "";
        let depth = 1;
        while (pos < tokens.length && depth > 0) {
          const cur = take();
          if (cur.type === "lbrace") depth += 1;
          else if (cur.type === "rbrace") { depth -= 1; continue; }
          else if (cur.type === "letter" || cur.type === "num" || cur.type === "op" || cur.type === "unicode") out += cur.value;
          else if (cur.type === "cmd") out += TEX_SYMBOLS[cur.name] || TEX_GREEK[cur.name] || cur.name;
        }
        return out;
      }
      take();
      return t.value || t.name || "";
    }

    function parseBracketArg(depth) {
      if (peek()?.type !== "op" || peek()?.value !== "[") return null;
      take();
      const items = [];
      while (pos < tokens.length) {
        const t = peek();
        if (t.type === "op" && t.value === "]") { take(); break; }
        items.push(parseScripted(depth + 1));
      }
      return `<mrow>${items.join("")}</mrow>`;
    }

    function parseGroupOrAtom(depth) {
      if (depth > MAX_DEPTH || pos >= tokens.length) return "<mrow></mrow>";
      const t = peek();
      if (t.type === "lbrace") {
        take();
        const body = parseSequence(depth + 1, (tok) => tok.type === "rbrace");
        if (peek()?.type === "rbrace") take();
        return `<mrow>${body}</mrow>`;
      }
      return parseAtom(depth + 1).html;
    }

    function parseEnvironment(envName, depth) {
      // Skip optional column specification like {lcc} for array
      if (envName === "array" && peek()?.type === "lbrace") readPlainGroupText();
      const rows = [];
      let currentRow = [];
      let currentCell = [];

      const flushCell = () => {
        currentRow.push(`<mtd>${currentCell.join("")}</mtd>`);
        currentCell = [];
      };
      const flushRow = () => {
        flushCell();
        rows.push(`<mtr>${currentRow.join("")}</mtr>`);
        currentRow = [];
      };

      while (pos < tokens.length) {
        const t = peek();
        if (t.type === "cmd" && t.name === "end") {
          take();
          readPlainGroupText();
          break;
        }
        if (t.type === "amp") { take(); flushCell(); continue; }
        if (t.type === "nl") { take(); flushRow(); continue; }
        currentCell.push(parseScripted(depth + 1));
      }
      if (currentCell.length > 0 || currentRow.length > 0) flushRow();

      const table = `<mtable>${rows.join("")}</mtable>`;
      const fences = {
        pmatrix: ["(", ")"], bmatrix: ["[", "]"], Bmatrix: ["{", "}"],
        vmatrix: ["|", "|"], Vmatrix: ["‖", "‖"], cases: ["{", ""]
      }[envName];
      if (!fences) return table;
      return `<mrow>${fences[0] ? `<mo stretchy="true">${esc(fences[0])}</mo>` : ""}${table}${fences[1] ? `<mo stretchy="true">${esc(fences[1])}</mo>` : ""}</mrow>`;
    }

    function parseAtom(depth) {
      if (depth > MAX_DEPTH || pos >= tokens.length) return { html: "", movableLimits: false };
      const t = take();

      if (t.type === "lbrace") {
        const body = parseSequence(depth + 1, (tok) => tok.type === "rbrace");
        if (peek()?.type === "rbrace") take();
        return { html: `<mrow>${body}</mrow>`, movableLimits: false };
      }
      if (t.type === "num") return { html: `<mn>${esc(t.value)}</mn>`, movableLimits: false };
      if (t.type === "letter") return { html: `<mi>${esc(t.value)}</mi>`, movableLimits: false };
      if (t.type === "unicode") return { html: `<mtext>${esc(t.value)}</mtext>`, movableLimits: false };
      if (t.type === "op") return { html: `<mo>${esc(t.value)}</mo>`, movableLimits: false };
      if (t.type === "prime") return { html: `<mo>${"′".repeat(t.count)}</mo>`, movableLimits: false };
      if (t.type === "textcmd") {
        const cls = t.name === "textbf" ? ' class="tex-bf"' : (t.name === "textit" ? ' class="tex-it"' : (t.name === "texttt" ? ' class="tex-tt"' : ""));
        const tag = t.name === "operatorname" ? "mi" : "mtext";
        const attr = tag === "mi" ? ' mathvariant="normal"' : "";
        const textVal = tag === "mtext" ? t.value.replace(/^ +| +$/g, (m) => "\u00A0".repeat(m.length)) : t.value;
        return { html: `<${tag}${attr}${cls}>${esc(textVal)}</${tag}>`, movableLimits: t.name === "operatorname" };
      }
      if (t.type !== "cmd") return { html: "", movableLimits: false };

      const name = t.name;
      if (name === "displaystyle" || name === "textstyle" || name === "scriptstyle" || name === "scriptscriptstyle" || name === "limits" || name === "nolimits") {
        return { html: "", movableLimits: false };
      }
      if (TEX_SPACES[name]) return { html: `<mspace width="${TEX_SPACES[name]}"/>`, movableLimits: false };
      if (TEX_GREEK[name]) return { html: `<mi>${TEX_GREEK[name]}</mi>`, movableLimits: false };
      if (TEX_BIG_OPS[name]) {
        return { html: `<mo largeop="true" movablelimits="true">${TEX_BIG_OPS[name]}</mo>`, movableLimits: true };
      }
      if (TEX_LIMIT_FUNCS.has(name)) {
        return { html: `<mi mathvariant="normal">${esc(name)}</mi>`, movableLimits: true };
      }
      if (TEX_UPRIGHT_FUNCS.has(name)) {
        return { html: `<mi mathvariant="normal">${esc(name)}</mi>`, movableLimits: false };
      }
      if (TEX_SYMBOLS[name]) return { html: `<mo>${esc(TEX_SYMBOLS[name])}</mo>`, movableLimits: false };

      if (name === "frac" || name === "dfrac" || name === "tfrac" || name === "cfrac") {
        const num = parseGroupOrAtom(depth + 1);
        const den = parseGroupOrAtom(depth + 1);
        return { html: `<mfrac>${num}${den}</mfrac>`, movableLimits: false };
      }
      if (name === "binom" || name === "dbinom" || name === "tbinom") {
        const top = parseGroupOrAtom(depth + 1);
        const bot = parseGroupOrAtom(depth + 1);
        return {
          html: `<mrow><mo stretchy="true">(</mo><mfrac linethickness="0">${top}${bot}</mfrac><mo stretchy="true">)</mo></mrow>`,
          movableLimits: false
        };
      }
      if (name === "sqrt") {
        const idx = parseBracketArg(depth + 1);
        const rad = parseGroupOrAtom(depth + 1);
        return { html: idx ? `<mroot>${rad}${idx}</mroot>` : `<msqrt>${rad}</msqrt>`, movableLimits: false };
      }
      if (name === "mathbb") {
        return { html: `<mi mathvariant="normal">${esc(mapBlackboard(readPlainGroupText()))}</mi>`, movableLimits: false };
      }
      if (name === "mathcal") {
        return { html: `<mi>${esc(mapCalligraphic(readPlainGroupText()))}</mi>`, movableLimits: false };
      }
      if (name === "mathrm") {
        const raw = readPlainGroupText();
        return { html: `<mi mathvariant="normal">${esc(raw)}</mi>`, movableLimits: false };
      }
      if (name === "mathbf" || name === "boldsymbol" || name === "bm") {
        return { html: `<mrow class="tex-bf">${parseGroupOrAtom(depth + 1)}</mrow>`, movableLimits: false };
      }
      if (name === "mathit") return { html: `<mrow class="tex-it">${parseGroupOrAtom(depth + 1)}</mrow>`, movableLimits: false };
      if (name === "mathsf") return { html: `<mrow class="tex-sf">${parseGroupOrAtom(depth + 1)}</mrow>`, movableLimits: false };
      if (name === "mathtt") return { html: `<mrow class="tex-tt">${parseGroupOrAtom(depth + 1)}</mrow>`, movableLimits: false };
      if (name === "pmod") {
        const arg = parseGroupOrAtom(depth + 1);
        return { html: `<mrow><mspace width="0.4em"/><mo>(</mo><mi mathvariant="normal">mod</mi><mspace width="0.25em"/>${arg}<mo>)</mo></mrow>`, movableLimits: false };
      }
      if (TEX_ACCENTS[name]) {
        const base = parseGroupOrAtom(depth + 1);
        return { html: `<mover accent="true">${base}<mo stretchy="true">${esc(TEX_ACCENTS[name])}</mo></mover>`, movableLimits: false };
      }
      if (name === "underline") {
        return { html: `<munder>${parseGroupOrAtom(depth + 1)}<mo stretchy="true">_</mo></munder>`, movableLimits: false };
      }
      if (name === "overbrace" || name === "underbrace") {
        const base = parseGroupOrAtom(depth + 1);
        const tag = name === "overbrace" ? "mover" : "munder";
        const brace = name === "overbrace" ? "⏞" : "⏟";
        return { html: `<${tag}>${base}<mo stretchy="true">${brace}</mo></${tag}>`, movableLimits: true };
      }
      if (name === "overset" || name === "stackrel" || name === "underset") {
        const script = parseGroupOrAtom(depth + 1);
        const base = parseGroupOrAtom(depth + 1);
        const tag = name === "underset" ? "munder" : "mover";
        return { html: `<${tag}>${base}${script}</${tag}>`, movableLimits: false };
      }
      if (name === "left") {
        const openDelim = readDelim();
        const inner = parseSequence(depth + 1, (tok) => tok.type === "cmd" && tok.name === "right");
        let closeDelim = "";
        if (peek()?.type === "cmd" && peek()?.name === "right") {
          take();
          closeDelim = readDelim();
        }
        return {
          html: `<mrow>${openDelim ? `<mo stretchy="true">${esc(openDelim)}</mo>` : ""}${inner}${closeDelim ? `<mo stretchy="true">${esc(closeDelim)}</mo>` : ""}</mrow>`,
          movableLimits: false
        };
      }
      if (TEX_DELIM_SIZE_CMDS.has(name)) {
        const delim = readDelim();
        return { html: delim ? `<mo stretchy="true">${esc(delim)}</mo>` : "", movableLimits: false };
      }
      if (name === "begin") {
        const envName = readPlainGroupText().trim();
        return { html: parseEnvironment(envName, depth + 1), movableLimits: false };
      }
      if (name === "not") {
        const nextTok = peek();
        if (nextTok?.type === "cmd" && nextTok.name === "in") { take(); return { html: "<mo>∉</mo>", movableLimits: false }; }
        if (nextTok?.type === "op" && nextTok.value === "=") { take(); return { html: "<mo>≠</mo>", movableLimits: false }; }
        return { html: "<mo≯</mo>", movableLimits: false };
      }
      return { html: `<mi mathvariant="normal">${esc(name)}</mi>`, movableLimits: false };
    }

    function parseScripted(depth) {
      if (depth > MAX_DEPTH || pos >= tokens.length) return "";
      let atom;
      if (peek()?.type === "sub" || peek()?.type === "sup") {
        atom = { html: "<mrow></mrow>", movableLimits: false };
      } else {
        atom = parseAtom(depth + 1);
      }
      if (!atom.html) return "";

      let sub = null;
      let sup = null;
      let forceLimits = null;
      let primes = 0;

      while (pos < tokens.length) {
        const next = peek();
        if (next.type === "cmd" && (next.name === "limits" || next.name === "nolimits")) {
          take();
          forceLimits = next.name === "limits";
          continue;
        }
        if (next.type === "prime") {
          take();
          primes += next.count;
          continue;
        }
        if (next.type === "sub" && sub === null) {
          take();
          sub = parseGroupOrAtom(depth + 1);
          continue;
        }
        if (next.type === "sup" && sup === null) {
          take();
          sup = parseGroupOrAtom(depth + 1);
          continue;
        }
        break;
      }

      if (primes > 0) {
        const primeEl = `<mo>${"′".repeat(primes)}</mo>`;
        sup = sup ? `<mrow>${primeEl}${sup}</mrow>` : primeEl;
      }
      if (sub === null && sup === null) return atom.html;

      const useUnderOver = forceLimits === true || (forceLimits !== false && display && atom.movableLimits);
      if (sub !== null && sup !== null) {
        const tag = useUnderOver ? "munderover" : "msubsup";
        return `<${tag}>${atom.html}${sub}${sup}</${tag}>`;
      }
      if (sub !== null) {
        const tag = useUnderOver ? "munder" : "msub";
        return `<${tag}>${atom.html}${sub}</${tag}>`;
      }
      const tag = useUnderOver ? "mover" : "msup";
      return `<${tag}>${atom.html}${sup}</${tag}>`;
    }

    function parseSequence(depth, stopPred) {
      const parts = [];
      while (pos < tokens.length) {
        const t = peek();
        if (stopPred && stopPred(t)) break;
        if (t.type === "rbrace" || t.type === "amp" || t.type === "nl") break;
        if (t.type === "cmd" && (t.name === "right" || t.name === "end")) break;
        const prevPos = pos;
        const rendered = parseScripted(depth + 1);
        if (rendered) parts.push(rendered);
        if (pos === prevPos) pos += 1;
      }
      return parts.join("");
    }

    const body = parseSequence(0, null);
    return `<math xmlns="http://www.w3.org/1998/Math/MathML"${display ? ' display="block"' : ""}><mrow>${body}</mrow></math>`;
  }

  // ── Safe Markdown + Links + File Pills + Math Renderer ──
  const FILE_EXT = "(?:mjs|cjs|js|jsx|ts|tsx|py|go|rs|java|kt|swift|rb|php|sh|zsh|json|ya?ml|toml|md|css|scss|html|sql|vue|svelte|c|cc|cpp|h|hpp)";
  const FILE_LOC = "(?::\\d+(?:[-–]\\d+)?|#L\\d+(?:[-–]L?\\d+)?)?";
  const EXACT_FILE_PATH_RE = new RegExp(`^(?:~\\/|\\/)?(?:[A-Za-z0-9_@.-]+\\/)*[A-Za-z0-9_.-]+\\.${FILE_EXT}${FILE_LOC}$`);
  const BARE_FILE_PATH_RE = new RegExp(`(^|[\\s(（【"'\\\`])((?:~\\/|\\/)?(?:[A-Za-z0-9_@.-]+\\/)*[A-Za-z0-9_.-]+\\.${FILE_EXT}${FILE_LOC})(?=$|[\\s,.;:)）】"'\\\`])`, "g");

  function isSafeWebUrl(url) {
    return /^(?:https?:\/\/|mailto:)/i.test(url);
  }

  function normalizeLocalHref(rawHref) {
    let href = rawHref.trim();
    if (/^file:\/\//i.test(href)) {
      href = href.replace(/^file:\/\//i, "");
      try {
        const hashIdx = href.indexOf("#");
        if (hashIdx !== -1) {
          href = decodeURIComponent(href.slice(0, hashIdx)) + href.slice(hashIdx);
        } else {
          href = decodeURIComponent(href);
        }
      } catch {
        // Keep raw path on malformed percent encoding.
      }
      if (/^\/[A-Za-z]:\//.test(href)) href = href.slice(1);
      return href;
    }
    if (href.startsWith("/") || href.startsWith("~/")) return href;
    if (EXACT_FILE_PATH_RE.test(href)) return href;
    return "";
  }

  function renderFilePillHtml(copyPath, labelHtml) {
    return `<button type="button" class="md-file-pill" data-copy="${esc(copyPath)}" title="点击复制路径: ${esc(copyPath)}">${FILE_ICON_SVG}<span>${labelHtml}</span></button>`;
  }

  function renderWebLinkHtml(href, labelHtml) {
    return `<a class="md-link" href="${esc(href)}" target="_blank" rel="noopener noreferrer" title="${esc(href)}"><span>${labelHtml}</span>${EXT_LINK_SVG}</a>`;
  }

  function replaceMarkdownLinks(src, pushToken, renderLabel) {
    let out = "";
    let i = 0;
    const len = src.length;

    while (i < len) {
      if (src[i] === "[" && (i === 0 || src[i - 1] !== "\\" && src[i - 1] !== "!")) {
        // Scan balanced [...] label
        let j = i + 1;
        let bracketDepth = 1;
        while (j < len && bracketDepth > 0 && src[j] !== "\n") {
          if (src[j] === "\\" && j + 1 < len) { j += 2; continue; }
          if (src[j] === "[") bracketDepth += 1;
          else if (src[j] === "]") bracketDepth -= 1;
          j += 1;
        }
        if (bracketDepth === 0 && src[j] === "(") {
          const label = src.slice(i + 1, j - 1);
          let k = j + 1;
          let parenDepth = 1;
          while (k < len && parenDepth > 0 && src[k] !== "\n") {
            if (src[k] === "\\" && k + 1 < len) { k += 2; continue; }
            if (src[k] === "(") parenDepth += 1;
            else if (src[k] === ")") parenDepth -= 1;
            k += 1;
          }
          if (parenDepth === 0) {
            const rawTarget = src.slice(j + 1, k - 1).trim();
            // Strip optional markdown link title: (url "title") or (<url>)
            let href = rawTarget;
            if (href.startsWith("<")) {
              const closeAngle = href.indexOf(">");
              if (closeAngle > 1) href = href.slice(1, closeAngle).trim();
            } else {
              const titleMatch = href.match(/^(\S+)\s+(?:"[^"]*"|'[^']*')$/);
              if (titleMatch) href = titleMatch[1];
            }
            if (href) {
              const labelHtml = renderLabel(label);
              if (isSafeWebUrl(href)) {
                out += pushToken(renderWebLinkHtml(href, labelHtml));
                i = k;
                continue;
              }
              const localPath = normalizeLocalHref(href);
              if (localPath) {
                out += pushToken(
                  `<button type="button" class="md-file-link" data-copy="${esc(localPath)}" title="点击复制路径: ${esc(localPath)}">${FILE_ICON_SVG}<span>${labelHtml}</span></button>`
                );
                i = k;
                continue;
              }
              // Disallow unsafe schemes (javascript:, data:, vbscript:) by rendering plain label only.
              if (/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(href)) {
                out += pushToken(labelHtml);
                i = k;
                continue;
              }
            }
          }
        }
      }
      out += src[i];
      i += 1;
    }
    return out;
  }

  function replaceInlineDollarMath(src, pushToken) {
    let out = "";
    let i = 0;
    const len = src.length;
    while (i < len) {
      if (src[i] === "$" && (i === 0 || src[i - 1] !== "\\")) {
        const isDouble = src[i + 1] === "$";
        if (isDouble) {
          const close = src.indexOf("$$", i + 2);
          if (close > i + 2) {
            const tex = src.slice(i + 2, close).trim();
            if (tex) {
              out += pushToken(`<span class="md-math-inline">${renderLatexToMathML(tex, { display: false })}</span>`);
              i = close + 2;
              continue;
            }
          }
        } else {
          const prev = i > 0 ? src[i - 1] : "";
          const next = i + 1 < len ? src[i + 1] : "";
          // Avoid false positives on currency ($100) or shell variables ($HOME): require non-whitespace after opening $.
          if (next && !/\s/.test(next) && !/[A-Za-z0-9]/.test(prev)) {
            let j = i + 1;
            let close = -1;
            while (j < len && src[j] !== "\n") {
              if (src[j] === "\\" && j + 1 < len) { j += 2; continue; }
              if (src[j] === "$") {
                const beforeClose = src[j - 1];
                const afterClose = j + 1 < len ? src[j + 1] : "";
                if (!/\s/.test(beforeClose) && !/[0-9]/.test(afterClose)) {
                  close = j;
                }
                break;
              }
              j += 1;
            }
            if (close > i + 1) {
              const tex = src.slice(i + 1, close);
              // Reject prices ("$5 - $10") and shell env variables ("$HOME ... $PATH").
              if (!/^\d[\d,.]*(?:\s|$)/.test(tex) && !/^[A-Z][A-Z0-9_]{2,}(?:\s|$)/.test(tex)) {
                out += pushToken(`<span class="md-math-inline">${renderLatexToMathML(tex, { display: false })}</span>`);
                i = close + 1;
                continue;
              }
            }
          }
        }
      }
      out += src[i];
      i += 1;
    }
    return out;
  }

  function trimBareUrl(rawUrl) {
    let url = rawUrl;
    let suffix = "";
    while (url.length > 0) {
      const last = url[url.length - 1];
      if (/[.,;:!?。，；：！？）】》"'`>]/.test(last)) {
        suffix = last + suffix;
        url = url.slice(0, -1);
        continue;
      }
      if (last === ")") {
        const opens = (url.match(/\(/g) || []).length;
        const closes = (url.match(/\)/g) || []).length;
        if (closes > opens) {
          suffix = last + suffix;
          url = url.slice(0, -1);
          continue;
        }
      }
      if (last === "]") {
        const opens = (url.match(/\[/g) || []).length;
        const closes = (url.match(/\]/g) || []).length;
        if (closes > opens) {
          suffix = last + suffix;
          url = url.slice(0, -1);
          continue;
        }
      }
      break;
    }
    return { url, suffix };
  }

  function applyInlineEmphasis(escaped) {
    let safe = escaped.replace(/~~([^~\n]+)~~/g, "<del>$1</del>");
    safe = safe.replace(/\*\*([^*\n]+)\*\*/g, "<strong>$1</strong>");
    safe = safe.replace(/(^|[\s(（])\*([^*\n]+)\*(?=$|[\s,.;:)）】。，；：])/g, "$1<em>$2</em>");
    return safe;
  }

  function renderInlineMarkdown(raw, { allowLinks = true } = {}) {
    const tokens = [];
    const codeSpans = [];
    const pushToken = (html) => {
      const idx = tokens.length;
      tokens.push(html);
      return `\u0000T${idx}\u0000`;
    };
    const pushCode = (code) => {
      const idx = codeSpans.length;
      codeSpans.push(code);
      return `\u0000C${idx}\u0000`;
    };

    // 1. Inline code spans (double-backtick first, then single-backtick)
    let work = String(raw ?? "").replace(/``([^\n]+?)``|`([^`\n]+)`/g, (_, dbl, sgl) =>
      pushCode(dbl !== undefined ? dbl.trim() : sgl)
    );

    // 2. Inline LaTeX math: \(...\), inline \[...\], and $...$ / $$...$$
    work = work.replace(/\\\((.+?)\\\)/g, (_, tex) =>
      pushToken(`<span class="md-math-inline">${renderLatexToMathML(tex, { display: false })}</span>`)
    );
    work = work.replace(/\\\[(.+?)\\\]/g, (_, tex) =>
      pushToken(`<span class="md-math-inline">${renderLatexToMathML(tex, { display: true })}</span>`)
    );
    work = replaceInlineDollarMath(work, pushToken);

    // 3. Markdown links [label](href), angle autolinks <https://...>, and bare URLs
    if (allowLinks) {
      const renderLinkLabel = (label) => {
        const safeLabel = applyInlineEmphasis(esc(label));
        return safeLabel
          .replace(/\u0000C(\d+)\u0000/g, (_, idx) => `<code class="md-inline-code">${esc(codeSpans[Number(idx)] ?? "")}</code>`)
          .replace(/\u0000T(\d+)\u0000/g, (_, idx) => tokens[Number(idx)] || "");
      };
      work = replaceMarkdownLinks(work, pushToken, renderLinkLabel);
      work = work.replace(/<(https?:\/\/[^\s<>]+)>/gi, (_, url) =>
        pushToken(renderWebLinkHtml(url, esc(url)))
      );
      work = work.replace(/(^|[^\w/])(https?:\/\/[^\s<>'"]+)/gi, (_, prefix, rawUrl) => {
        const { url, suffix } = trimBareUrl(rawUrl);
        if (!url) return prefix + rawUrl;
        return prefix + pushToken(renderWebLinkHtml(url, esc(url))) + suffix;
      });
    }

    // 4. Escape remaining plain prose before applying file-path pills & emphasis
    let safe = esc(work);

    // 5. Bare local file paths in prose (never touches masked code, math, or URLs)
    if (allowLinks) {
      safe = safe.replace(BARE_FILE_PATH_RE, (full, prefix, fp) =>
        `${prefix}${pushToken(renderFilePillHtml(fp, esc(fp)))}`
      );
    }

    // 6. Emphasis & strikethrough
    safe = applyInlineEmphasis(safe);

    // 7. Restore code spans (upgrading exact file paths outside links to clickable pills) & masked tokens
    safe = safe.replace(/\u0000C(\d+)\u0000/g, (_, idx) => {
      const code = codeSpans[Number(idx)] ?? "";
      const trimmed = code.trim();
      if (allowLinks && EXACT_FILE_PATH_RE.test(trimmed)) {
        return renderFilePillHtml(trimmed, esc(trimmed));
      }
      return `<code class="md-inline-code">${esc(code)}</code>`;
    });
    return safe.replace(/\u0000T(\d+)\u0000/g, (_, idx) => tokens[Number(idx)] || "");
  }

  function splitTableCells(line) {
    const trimmed = line.trim().replace(/^\|/, "").replace(/\|$/, "");
    const cells = [];
    let buf = "";
    let inCode = false;
    let inDollar = false;
    let inParenMath = false;

    for (let i = 0; i < trimmed.length; i += 1) {
      const ch = trimmed[i];
      if (ch === "\\" && i + 1 < trimmed.length) {
        const next = trimmed[i + 1];
        if (next === "|") { buf += "|"; i += 1; continue; }
        if (!inCode && (next === "(" || next === "[")) inParenMath = true;
        else if (!inCode && (next === ")" || next === "]")) inParenMath = false;
        buf += ch + next;
        i += 1;
        continue;
      }
      if (ch === "`") { inCode = !inCode; buf += ch; continue; }
      if (!inCode && ch === "$") { inDollar = !inDollar; buf += ch; continue; }
      if (ch === "|" && !inCode && !inDollar && !inParenMath) {
        cells.push(buf.trim());
        buf = "";
        continue;
      }
      buf += ch;
    }
    cells.push(buf.trim());
    return cells;
  }

  function renderProseBlock(text) {
    const lines = String(text || "").split(/\r?\n/);
    const out = [];
    let i = 0;

    const isTableSep = (line) => /^\s*\|?\s*:?-{2,}:?\s*(\|\s*:?-{2,}:?\s*)+\|?\s*$/.test(line);
    const isBlockBoundary = (line, idx) => {
      const t = line.trim();
      return (
        !t ||
        /^(?:#{1,6}\s+|[-*•]\s+|\d+\.\s+|>\s?|(?:-{3,}|\*{3,}|_{3,})$)/.test(t) ||
        (line.includes("|") && idx + 1 < lines.length && isTableSep(lines[idx + 1]))
      );
    };

    const renderListItem = (rawItem) => {
      const taskMatch = rawItem.match(/^\[( |x|X)\]\s+([\s\S]+)$/);
      if (taskMatch) {
        const checked = taskMatch[1].toLowerCase() === "x";
        return `<li class="md-task-item"><span class="md-task-box${checked ? " checked" : ""}">${checked ? "✓" : ""}</span><span>${renderInlineMarkdown(taskMatch[2])}</span></li>`;
      }
      return `<li>${renderInlineMarkdown(rawItem)}</li>`;
    };

    while (i < lines.length) {
      const line = lines[i];
      const trimmed = line.trim();
      if (!trimmed) { i += 1; continue; }

      if (/^(?:-{3,}|\*{3,}|_{3,})$/.test(trimmed)) {
        out.push('<hr class="md-hr" />');
        i += 1;
        continue;
      }

      const hMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
      if (hMatch) {
        const lvl = Math.min(4, hMatch[1].length);
        out.push(`<div class="md-h md-h${lvl}">${renderInlineMarkdown(hMatch[2])}</div>`);
        i += 1;
        continue;
      }

      if (line.includes("|") && i + 1 < lines.length && isTableSep(lines[i + 1])) {
        const headers = splitTableCells(line);
        i += 2;
        const rows = [];
        while (i < lines.length && lines[i].trim() && lines[i].includes("|")) {
          rows.push(splitTableCells(lines[i]));
          i += 1;
        }
        const thead = `<thead><tr>${headers.map((h) => `<th>${renderInlineMarkdown(h)}</th>`).join("")}</tr></thead>`;
        const tbody = `<tbody>${rows.map((r) => `<tr>${headers.map((_, ci) => `<td>${renderInlineMarkdown(r[ci] || "")}</td>`).join("")}</tr>`).join("")}</tbody>`;
        out.push(`<div class="md-table-wrap"><table class="md-table">${thead}${tbody}</table></div>`);
        continue;
      }

      if (/^>\s?/.test(trimmed)) {
        const qLines = [];
        while (i < lines.length && /^>\s?/.test(lines[i].trim())) {
          qLines.push(lines[i].trim().replace(/^>\s?/, ""));
          i += 1;
        }
        out.push(`<blockquote class="md-quote">${qLines.map((l) => renderInlineMarkdown(l)).join("<br/>")}</blockquote>`);
        continue;
      }

      if (/^[-*•]\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^[-*•]\s+/.test(lines[i].trim())) {
          items.push(lines[i].trim().replace(/^[-*•]\s+/, ""));
          i += 1;
        }
        out.push(`<ul class="md-list">${items.map(renderListItem).join("")}</ul>`);
        continue;
      }

      if (/^\d+\.\s+/.test(trimmed)) {
        const items = [];
        while (i < lines.length && /^\d+\.\s+/.test(lines[i].trim())) {
          items.push(lines[i].trim().replace(/^\d+\.\s+/, ""));
          i += 1;
        }
        out.push(`<ol class="md-list">${items.map((it) => `<li>${renderInlineMarkdown(it)}</li>`).join("")}</ol>`);
        continue;
      }

      const pLines = [];
      while (i < lines.length && !isBlockBoundary(lines[i], i)) {
        pLines.push(lines[i]);
        i += 1;
      }
      if (pLines.length > 0) {
        out.push(`<p class="md-p">${pLines.map((l) => renderInlineMarkdown(l)).join("<br/>")}</p>`);
      } else {
        i += 1;
      }
    }
    return out.join("");
  }

  function renderProseWithDisplayMath(segment, { streaming = false } = {}) {
    const lines = String(segment || "").split("\n");
    const out = [];
    const proseBuf = [];

    const flushProse = () => {
      if (proseBuf.length === 0) return;
      const html = renderProseBlock(proseBuf.join("\n"));
      if (html) out.push(html);
      proseBuf.length = 0;
    };

    const pushDisplayMath = (tex) => {
      const clean = tex.trim();
      if (!clean) return;
      out.push(`<div class="md-math-block">${renderLatexToMathML(clean, { display: true })}</div>`);
    };

    let i = 0;
    while (i < lines.length) {
      const trimmed = lines[i].trim();

      // Single-line \[ ... \] or $$ ... $$
      if (trimmed.startsWith("\\[") && trimmed.endsWith("\\]") && trimmed.length > 4) {
        flushProse();
        pushDisplayMath(trimmed.slice(2, -2));
        i += 1;
        continue;
      }
      if (trimmed.startsWith("$$") && trimmed.endsWith("$$") && trimmed.length > 4) {
        flushProse();
        pushDisplayMath(trimmed.slice(2, -2));
        i += 1;
        continue;
      }

      // Multi-line \[ ... \]
      if (trimmed.startsWith("\\[")) {
        const mathLines = [trimmed.slice(2)];
        let j = i + 1;
        let closed = false;
        let trailing = "";
        while (j < lines.length) {
          const closeIdx = lines[j].indexOf("\\]");
          if (closeIdx !== -1) {
            mathLines.push(lines[j].slice(0, closeIdx));
            trailing = lines[j].slice(closeIdx + 2).trim();
            closed = true;
            break;
          }
          mathLines.push(lines[j]);
          j += 1;
        }
        if (closed || streaming) {
          flushProse();
          pushDisplayMath(mathLines.join("\n"));
          if (trailing) proseBuf.push(trailing);
          i = closed ? j + 1 : lines.length;
          continue;
        }
      }

      // Multi-line $$ ... $$
      if (trimmed.startsWith("$$")) {
        const mathLines = [trimmed.slice(2)];
        let j = i + 1;
        let closed = false;
        let trailing = "";
        while (j < lines.length) {
          const closeIdx = lines[j].indexOf("$$");
          if (closeIdx !== -1) {
            mathLines.push(lines[j].slice(0, closeIdx));
            trailing = lines[j].slice(closeIdx + 2).trim();
            closed = true;
            break;
          }
          mathLines.push(lines[j]);
          j += 1;
        }
        if (closed || streaming) {
          flushProse();
          pushDisplayMath(mathLines.join("\n"));
          if (trailing) proseBuf.push(trailing);
          i = closed ? j + 1 : lines.length;
          continue;
        }
      }

      proseBuf.push(lines[i]);
      i += 1;
    }

    flushProse();
    return out.join("");
  }

  function renderMarkdown(rawText, { streaming = false } = {}) {
    const src = String(rawText ?? "").replace(/\r\n?/g, "\n").trim();
    if (!src) return "";

    const lines = src.split("\n");
    const out = [];
    const proseBuf = [];

    const flushProse = () => {
      if (proseBuf.length === 0) return;
      const html = renderProseWithDisplayMath(proseBuf.join("\n"), { streaming });
      if (html) out.push(html);
      proseBuf.length = 0;
    };

    let i = 0;
    while (i < lines.length) {
      const openMatch = lines[i].match(/^\s*(`{3,}|~{3,})(.*)$/);
      if (openMatch) {
        const fenceChar = openMatch[1][0];
        const fenceLen = openMatch[1].length;
        const lang = (openMatch[2] || "").trim().split(/\s+/)[0] || "code";
        const closeRe = new RegExp(`^\\s*${fenceChar}{${fenceLen},}\\s*$`);
        let j = i + 1;
        let closed = false;
        while (j < lines.length) {
          if (closeRe.test(lines[j])) {
            closed = true;
            break;
          }
          j += 1;
        }
        if (closed || streaming) {
          flushProse();
          const codeBody = lines.slice(i + 1, closed ? j : lines.length).join("\n");
          out.push(`<div class="md-code-block">
            <div class="md-code-head">
              <span>${esc(lang)}</span>
              <button type="button" class="md-code-copy" data-copy="${esc(codeBody)}">复制代码</button>
            </div>
            <pre>${esc(codeBody)}</pre>
          </div>`);
          i = closed ? j + 1 : lines.length;
          continue;
        }
      }
      proseBuf.push(lines[i]);
      i += 1;
    }
    flushProse();
    return out.join("");
  }

  root.CodexMarkdown = {
    esc,
    renderLatexToMathML,
    renderInlineMarkdown,
    renderMarkdown
  };
})(typeof globalThis !== "undefined" ? globalThis : window);
