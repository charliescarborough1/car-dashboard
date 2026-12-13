'use strict';
/**
 * A small GraphQL parser: enough for DIMO telemetry and identity queries.
 * Supports: anonymous or named query, variable definitions with defaults,
 * aliases, arguments (Int, Float, String, block string, Boolean, null, enum,
 * list, object, $variable), nested selection sets, @include/@skip, comments.
 * Not supported (reported as a GraphQL error): fragments, inline fragments,
 * multiple operations without operationName, subscriptions.
 */

class GqlError extends Error {}

function tokenize(src) {
  const toks = [];
  let i = 0;
  const n = src.length;
  while (i < n) {
    const ch = src[i];
    if (ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === ',' || ch === '﻿') { i++; continue; }
    if (ch === '#') { while (i < n && src[i] !== '\n') i++; continue; }
    if (src.startsWith('...', i)) { toks.push({ t: 'p', v: '...' }); i += 3; continue; }
    if ('{}()[]:!=@$|&'.includes(ch)) { toks.push({ t: 'p', v: ch }); i++; continue; }
    if (src.startsWith('"""', i)) {
      const end = src.indexOf('"""', i + 3);
      if (end < 0) throw new GqlError('Syntax Error: Unterminated string.');
      toks.push({ t: 's', v: src.slice(i + 3, end) });
      i = end + 3;
      continue;
    }
    if (ch === '"') {
      let j = i + 1;
      let s = '';
      while (j < n && src[j] !== '"') {
        if (src[j] === '\n') throw new GqlError('Syntax Error: Unterminated string.');
        if (src[j] === '\\') {
          const e = src[j + 1];
          const map = { '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' };
          if (e === 'u') { s += String.fromCharCode(parseInt(src.slice(j + 2, j + 6), 16)); j += 6; continue; }
          if (!(e in map)) throw new GqlError('Syntax Error: Invalid character escape sequence: \\' + e);
          s += map[e];
          j += 2;
          continue;
        }
        s += src[j++];
      }
      if (j >= n) throw new GqlError('Syntax Error: Unterminated string.');
      toks.push({ t: 's', v: s });
      i = j + 1;
      continue;
    }
    const num = /^-?(0|[1-9]\d*)(\.\d+)?([eE][+-]?\d+)?/.exec(src.slice(i, i + 64));
    if ((ch === '-' || (ch >= '0' && ch <= '9')) && num) {
      toks.push({ t: num[2] || num[3] ? 'f' : 'i', v: Number(num[0]) });
      i += num[0].length;
      continue;
    }
    const name = /^[_A-Za-z][_0-9A-Za-z]*/.exec(src.slice(i, i + 256));
    if (name) { toks.push({ t: 'n', v: name[0] }); i += name[0].length; continue; }
    throw new GqlError('Syntax Error: Unexpected character "' + ch + '".');
  }
  toks.push({ t: 'eof', v: '<EOF>' });
  return toks;
}

function parse(src) {
  const toks = tokenize(String(src));
  let k = 0;
  const peek = () => toks[k];
  const next = () => toks[k++];
  const isP = (v) => peek().t === 'p' && peek().v === v;
  const expectP = (v) => { const t = next(); if (t.t !== 'p' || t.v !== v) throw new GqlError('Syntax Error: Expected "' + v + '", found ' + t.v + '.'); };
  const expectName = () => { const t = next(); if (t.t !== 'n') throw new GqlError('Syntax Error: Expected Name, found ' + t.v + '.'); return t.v; };

  function parseValue(isConst) {
    const t = peek();
    if (t.t === 'p' && t.v === '$') {
      if (isConst) throw new GqlError('Syntax Error: Unexpected variable in constant value.');
      next();
      return { kind: 'var', name: expectName() };
    }
    if (t.t === 'p' && t.v === '[') {
      next();
      const items = [];
      while (!isP(']')) items.push(parseValue(isConst));
      next();
      return { kind: 'list', items };
    }
    if (t.t === 'p' && t.v === '{') {
      next();
      const fields = {};
      while (!isP('}')) { const nm = expectName(); expectP(':'); fields[nm] = parseValue(isConst); }
      next();
      return { kind: 'object', fields };
    }
    next();
    if (t.t === 'i' || t.t === 'f') return { kind: 'const', value: t.v };
    if (t.t === 's') return { kind: 'const', value: t.v };
    if (t.t === 'n') {
      if (t.v === 'true') return { kind: 'const', value: true };
      if (t.v === 'false') return { kind: 'const', value: false };
      if (t.v === 'null') return { kind: 'const', value: null };
      return { kind: 'enum', value: t.v };
    }
    throw new GqlError('Syntax Error: Unexpected ' + t.v + '.');
  }

  function parseArgs() {
    const args = {};
    if (!isP('(')) return args;
    next();
    while (!isP(')')) { const nm = expectName(); expectP(':'); args[nm] = parseValue(false); }
    next();
    return args;
  }

  function parseDirectives() {
    const dirs = [];
    while (isP('@')) { next(); dirs.push({ name: expectName(), args: parseArgs() }); }
    return dirs;
  }

  function parseSelectionSet() {
    expectP('{');
    const sel = [];
    while (!isP('}')) {
      if (isP('...')) throw new GqlError('Fragments are not supported by the DIMO simulator.');
      let name = expectName();
      let alias = null;
      if (isP(':')) { next(); alias = name; name = expectName(); }
      const args = parseArgs();
      const directives = parseDirectives();
      const selection = isP('{') ? parseSelectionSet() : null;
      sel.push({ alias, name, args, directives, selection });
    }
    next();
    if (!sel.length) throw new GqlError('Syntax Error: Expected Name, found "}".');
    return sel;
  }

  function parseType() {
    let ty;
    if (isP('[')) { next(); ty = { list: parseType() }; expectP(']'); } else ty = { name: expectName() };
    if (isP('!')) { next(); ty.nonNull = true; }
    return ty;
  }

  const ops = [];
  while (peek().t !== 'eof') {
    if (isP('{')) { ops.push({ type: 'query', name: null, vars: {}, selection: parseSelectionSet() }); continue; }
    const kw = expectName();
    if (kw === 'fragment') throw new GqlError('Fragments are not supported by the DIMO simulator.');
    if (kw !== 'query' && kw !== 'mutation' && kw !== 'subscription') throw new GqlError('Syntax Error: Unexpected Name "' + kw + '".');
    let name = null;
    if (peek().t === 'n') name = next().v;
    const vars = {};
    if (isP('(')) {
      next();
      while (!isP(')')) {
        expectP('$');
        const vn = expectName();
        expectP(':');
        const type = parseType();
        let dflt;
        if (isP('=')) { next(); dflt = parseValue(true); }
        parseDirectives();
        vars[vn] = { type, dflt };
      }
      next();
    }
    parseDirectives();
    ops.push({ type: kw, name, vars, selection: parseSelectionSet() });
  }
  if (!ops.length) throw new GqlError('Syntax Error: Unexpected <EOF>.');
  return ops;
}

function valueOf(node, variables) {
  switch (node.kind) {
    case 'const': return node.value;
    case 'enum': return node.value;
    case 'var':
      if (!variables || !(node.name in variables)) return undefined;
      return variables[node.name];
    case 'list': return node.items.map((x) => valueOf(x, variables));
    case 'object': {
      const o = {};
      for (const key of Object.keys(node.fields)) o[key] = valueOf(node.fields[key], variables);
      return o;
    }
    default: return undefined;
  }
}

/** -> {op, variables} with defaults applied and required variables checked. */
function prepare(query, variables, operationName) {
  const ops = parse(query);
  let op;
  if (operationName) {
    op = ops.find((o) => o.name === operationName);
    if (!op) throw new GqlError('Unknown operation named "' + operationName + '".');
  } else {
    if (ops.length > 1) throw new GqlError('Must provide operation name if query contains multiple operations.');
    op = ops[0];
  }
  const vars = Object.assign({}, variables || {});
  for (const vn of Object.keys(op.vars)) {
    const def = op.vars[vn];
    if (!(vn in vars) && def.dflt) vars[vn] = valueOf(def.dflt, {});
    if (def.type.nonNull && (vars[vn] === undefined || vars[vn] === null)) {
      throw new GqlError('Variable "$' + vn + '" of required type was not provided.');
    }
  }
  return { op, variables: vars };
}

function argsOf(field, variables) {
  const out = {};
  for (const k of Object.keys(field.args)) out[k] = valueOf(field.args[k], variables);
  return out;
}

function included(field, variables) {
  for (const d of field.directives) {
    const a = argsOf({ args: d.args }, variables);
    if (d.name === 'include' && !a.if) return false;
    if (d.name === 'skip' && a.if) return false;
  }
  return true;
}

module.exports = { parse, prepare, argsOf, included, GqlError, tokenize };
