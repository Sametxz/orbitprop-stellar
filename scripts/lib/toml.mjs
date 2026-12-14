// Minimal TOML reader for the flat files in config/: [sections] with
// `key = value`, where value is a number, a "string", true/false or a
// one-line [array] of those. Anything else is rejected.

function parseValue(raw, where) {
  const v = raw.trim();
  if (v.startsWith("[")) {
    if (!v.endsWith("]")) throw new Error(`${where}: arrays must be on one line`);
    const inner = v.slice(1, -1).trim();
    return inner ? inner.split(",").map((x) => parseValue(x, where)) : [];
  }
  if (v.startsWith('"')) {
    if (!v.endsWith('"') || v.length < 2) throw new Error(`${where}: bad string`);
    return v.slice(1, -1);
  }
  if (v === "true" || v === "false") return v === "true";
  const n = Number(v.replaceAll("_", ""));
  if (v === "" || Number.isNaN(n)) throw new Error(`${where}: unsupported value ${v}`);
  return n;
}

export function parseToml(text) {
  const out = {};
  let section = null;
  text.split(/\r?\n/).forEach((line, i) => {
    const where = `line ${i + 1}`;
    const l = line.replace(/\s+#.*$/, "").replace(/^#.*$/, "").trim();
    if (!l) return;
    const sec = l.match(/^\[([A-Za-z0-9_.-]+)\]$/);
    if (sec) {
      section = out[sec[1]] = {};
      return;
    }
    const kv = l.match(/^([A-Za-z0-9_]+)\s*=\s*(.+)$/);
    if (!kv || !section) throw new Error(`${where}: expected key = value inside a [section]`);
    section[kv[1]] = parseValue(kv[2], where);
  });
  return out;
}
