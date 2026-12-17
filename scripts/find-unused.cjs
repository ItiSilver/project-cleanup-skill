#!/usr/bin/env node
'use strict';
/*
 * find-unused.cjs - read-only scan for dead code that Knip does not report in
 * Angular / NestJS projects. It never writes to, moves or deletes project files.
 *
 *   node find-unused.cjs [--root DIR] [--tsconfig FILE] [--json]
 *                        [--fallback [--entry PATH]...]
 *
 * Always reports:
 *   member        public/protected class method, accessor or property nobody uses
 *                 (templates are checked too)
 *   registered    component, directive, pipe or provider that is imported or
 *                 registered somewhere but never rendered, routed or injected
 *   resource      template, stylesheet or asset whose file name appears nowhere
 *
 * With --fallback (only when Knip cannot be run) also reports:
 *   export        exported symbol nobody uses
 *   file          TypeScript file not reachable from an entry file
 *
 * Uses the project's own TypeScript. Exit code 0 = scan finished, 2 = scan failed.
 */
const fs = require('fs');
const path = require('path');

// ---------------------------------------------------------------- arguments
const opts = { root: process.cwd(), tsconfig: null, json: false, fallback: false, entry: [] };
for (let i = 2; i < process.argv.length; i++) {
  const a = process.argv[i];
  if (a === '--json' || a === '--fallback') opts[a.slice(2)] = true;
  else if (a === '--entry') opts.entry.push(process.argv[++i]);
  else if (a === '--root' || a === '--tsconfig') opts[a.slice(2)] = process.argv[++i];
  else fail(`Unknown argument: ${a}`);
}
const root = path.resolve(opts.root);

function fail(message) {
  console.error(`find-unused: ${message}`);
  process.exit(2);
}

let ts;
try {
  ts = require(require.resolve('typescript', { paths: [root, process.cwd()] }));
} catch {
  fail(`TypeScript not found from ${root}. Install the project's dependencies first.`);
}
if (typeof ts.createLanguageService !== 'function') {
  fail(`TypeScript ${ts.version} has no JavaScript API. Use a 5.x or 6.x version.`);
}

const tsconfig = opts.tsconfig
  ? path.resolve(opts.tsconfig)
  : ['tsconfig.json', 'tsconfig.base.json'].map((f) => path.join(root, f)).find((f) => fs.existsSync(f));
if (!tsconfig || !fs.existsSync(tsconfig)) fail('No tsconfig found. Pass one with --tsconfig.');

// -------------------------------------------------------------------- files
const SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'out', 'out-tsc', 'coverage', 'tmp', 'bower_components']);
const TEXT = /\.(ts|tsx|mts|cts|js|mjs|cjs|jsx|html|css|scss|sass|less|json|webmanifest)$/i;
const MARKUP = /\.(html|css|scss|sass|less)$/i;
const ASSET = /\.(svg|png|jpe?g|gif|webp|avif|ico|woff2?|ttf|eot|otf|mp3|mp4|webm|pdf)$/i;
const files = [];
(function walk(dir) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      if (!SKIP_DIRS.has(e.name) && !e.name.startsWith('.')) walk(p);
    } else if (e.isFile()) files.push(p);
  }
})(root);

const rel = (f) => path.relative(root, f).split(path.sep).join('/');
const isTs = (f) => /\.(ts|tsx|mts|cts)$/.test(f);
const isDts = (f) => /\.d\.[mc]?ts$/.test(f);
const isTest = (f) => /\.(spec|test|e2e-spec|cy)\.tsx?$|(^|\/)(__tests__|__mocks__|e2e|test|tests|cypress)\//.test(rel(f));
const tsFiles = files.filter(isTs);
const read = (f) => fs.readFileSync(f, 'utf8');

// --------------------------------------------------------- language service
const raw = ts.readConfigFile(tsconfig, ts.sys.readFile);
if (raw.error) fail(ts.flattenDiagnosticMessageText(raw.error.messageText, '\n'));
const options = {
  ...ts.parseJsonConfigFileContent(raw.config, ts.sys, path.dirname(tsconfig)).options,
  noEmit: true, skipLibCheck: true, composite: false, incremental: false,
};
const norm = (f) => f.split(path.sep).join('/');
const service = ts.createLanguageService({
  getScriptFileNames: () => tsFiles.map(norm),
  getScriptVersion: () => '0',
  getScriptSnapshot: (f) => (ts.sys.fileExists(f) ? ts.ScriptSnapshot.fromString(ts.sys.readFile(f)) : undefined),
  getCurrentDirectory: () => path.dirname(tsconfig),
  getCompilationSettings: () => options,
  getDefaultLibFileName: (o) => ts.getDefaultLibFilePath(o),
  fileExists: ts.sys.fileExists, readFile: ts.sys.readFile, readDirectory: ts.sys.readDirectory,
  directoryExists: ts.sys.directoryExists, getDirectories: ts.sys.getDirectories, realpath: ts.sys.realpath,
});
const program = service.getProgram();
const checker = program.getTypeChecker();
const sources = tsFiles.map((f) => program.getSourceFile(norm(f))).filter((s) => s && !isDts(s.fileName));

// ------------------------------------------------------------------ helpers
const K = ts.SyntaxKind;
const WORD = /[A-Za-z_$][\w$]*/g;
const decoratorsOf = (n) => (ts.canHaveDecorators(n) && ts.getDecorators(n)) || [];
const decoratorName = (d) => {
  const e = ts.isCallExpression(d.expression) ? d.expression.expression : d.expression;
  return ts.isPropertyAccessExpression(e) ? e.name.text : e.getText();
};
const modifier = (n, kind) => !!(ts.canHaveModifiers(n) && ts.getModifiers(n) || []).some((m) => m.kind === kind);
const isStringy = (n) => ts.isStringLiteral(n) || ts.isNoSubstitutionTemplateLiteral(n);
function metadata(decorator, key) {
  const arg = ts.isCallExpression(decorator.expression) && decorator.expression.arguments[0];
  if (!arg || !ts.isObjectLiteralExpression(arg)) return undefined;
  const p = arg.properties.find((x) => ts.isPropertyAssignment(x) && x.name.getText() === key);
  return p && isStringy(p.initializer) ? p.initializer.text : undefined;
}
function nodeAt(sf, pos) {
  let found = sf;
  (function visit(n) {
    if (pos >= n.getStart(sf) && pos < n.getEnd()) { found = n; ts.forEachChild(n, visit); }
  })(sf);
  return found;
}
const where = (sf, pos) => `${rel(sf.fileName)}:${sf.getLineAndCharacterOfPosition(pos).line + 1}`;

// ----------------------------------------- index identifiers and templates
const idCount = new Map();      // identifier -> occurrences in all TypeScript files
const strings = new Set();      // string values outside class decorators (possible dynamic access)
const lazyFiles = new Set();    // files loaded with import('...'), whose default export is then used unnamed
let templateText = files.filter((f) => /\.html$/i.test(f)).map(read).join('\n');
for (const sf of sources) {
  (function visit(n, inDecorator) {
    if (ts.isCallExpression(n) && n.expression.kind === K.ImportKeyword && n.arguments[0] && isStringy(n.arguments[0])) {
      const r = ts.resolveModuleName(n.arguments[0].text, sf.fileName, options, ts.sys).resolvedModule;
      if (r) lazyFiles.add(norm(r.resolvedFileName));
    }
    if (ts.isIdentifier(n)) idCount.set(n.text, (idCount.get(n.text) || 0) + 1);
    else if (isStringy(n) || n.kind === K.TemplateHead || n.kind === K.TemplateMiddle || n.kind === K.TemplateTail) {
      // Inline templates and host bindings live in class decorators.
      if (inDecorator) templateText += `\n${n.text}`;
      else strings.add(n.text);
    }
    const next = inDecorator || (ts.isDecorator(n) && ts.isClassLike(n.parent));
    ts.forEachChild(n, (c) => visit(c, next));
  })(sf, false);
}
// Selectors sit in decorators too, so they are stripped before looking for usages of them.
const templateWords = new Set(templateText.match(WORD) || []);
const htmlText = files.filter((f) => /\.html$/i.test(f)).map(read).join('\n') + '\n' +
  sources.flatMap((sf) => {
    const out = [];
    (function visit(n) {
      if (ts.isPropertyAssignment(n) && n.name.getText() === 'template') out.push(n.initializer.getText());
      ts.forEachChild(n, visit);
    })(sf);
    return out;
  }).join('\n');

// --------------------------------------------------------------- candidates
const FRAMEWORK = new Set(['Component', 'Directive', 'Pipe', 'Injectable', 'Controller']);
const REGISTER_KEYS = new Set(['imports', 'declarations', 'providers', 'viewProviders', 'exports', 'entryComponents']);
// Called by Angular, NestJS or JavaScript itself, often without an "implements" clause.
const CALLED_BY_FRAMEWORK = new Set([
  'ngOnInit', 'ngOnDestroy', 'ngOnChanges', 'ngDoCheck', 'ngAfterViewInit', 'ngAfterViewChecked',
  'ngAfterContentInit', 'ngAfterContentChecked', 'ngDoBootstrap', 'writeValue', 'registerOnChange',
  'registerOnTouched', 'setDisabledState', 'validate', 'registerOnValidatorChange', 'transform', 'canActivate',
  'canActivateChild', 'canDeactivate', 'canLoad', 'canMatch', 'resolve', 'intercept', 'handleError', 'use', 'catch',
  'configure', 'onModuleInit', 'onModuleDestroy', 'onApplicationBootstrap', 'onApplicationShutdown',
  'beforeApplicationShutdown', 'afterInit', 'handleConnection', 'handleDisconnect', 'toJSON', 'toString', 'valueOf',
]);
const candidates = [];
function add(kind, node, name, nameNode, extra) {
  const sf = node.getSourceFile();
  if (kind !== 'member' && modifier(node, K.DefaultKeyword) && lazyFiles.has(sf.fileName)) return;
  candidates.push({ kind, node, name, nameNode, sf, ...extra });
}

// Returns 'yes' when a base class or interface declares the member, 'unknown' when its type cannot be resolved.
function inherited(cls, name) {
  let unknown = false;
  for (const clause of cls.heritageClauses || []) {
    for (const t of clause.types) {
      const type = checker.getTypeAtLocation(t);
      if (type.flags & ts.TypeFlags.Any) unknown = true;
      else if (checker.getPropertyOfType(type, name)) return 'yes';
    }
  }
  return unknown ? 'unknown' : 'no';
}

function collectClass(cls) {
  if (!cls.name) return;
  const decorators = decoratorsOf(cls);
  const framework = decorators.find((d) => FRAMEWORK.has(decoratorName(d)));
  const classDecorator = framework && decoratorName(framework);

  for (const m of cls.members) {
    const method = ts.isMethodDeclaration(m) || ts.isAccessor(m);
    if (!method && !(ts.isPropertyDeclaration(m) && framework)) continue;
    if (!m.name || !ts.isIdentifier(m.name)) continue;
    if (decoratorsOf(m).length) continue;                                   // routes, inputs, cron jobs, listeners
    if ([K.PrivateKeyword, K.AbstractKeyword, K.OverrideKeyword, K.DeclareKeyword].some((k) => modifier(m, k))) continue;
    if (ts.isMethodDeclaration(m) && !m.body) continue;                     // overload signature
    const name = m.name.text;
    if (CALLED_BY_FRAMEWORK.has(name) || templateWords.has(name)) continue;
    const base = inherited(cls, name);
    if (base === 'yes') continue;
    add('member', m, `${cls.name.text}.${name}`, m.name, {
      notes: base === 'unknown' ? ['base type could not be resolved'] : [], short: name,
    });
  }

  if (['Component', 'Directive', 'Pipe', 'Injectable'].includes(classDecorator)) {
    // Decorated methods (@Cron, @OnEvent, @Process...) and bootstrap hooks run without anyone injecting the class.
    const selfStarting = decorators.length > 1 || cls.members.some((m) =>
      (ts.isMethodDeclaration(m) && decoratorsOf(m).length) ||
      (m.name && /^(onModuleInit|onApplicationBootstrap)$/.test(m.name.getText())));
    if (classDecorator === 'Injectable' && selfStarting) return;
    if (rendered(classDecorator, framework)) return;
    const ext = (cls.heritageClauses || []).find((h) => h.token === K.ExtendsKeyword);
    add('registered', cls, cls.name.text, cls.name, {
      short: cls.name.text, role: classDecorator,
      notes: ext ? [`extends ${ext.types[0].getText()}, which may register it by itself`] : [],
    });
  }
}

const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function rendered(role, decorator) {
  if (role === 'Pipe') {
    const name = metadata(decorator, 'name');
    return !!name && new RegExp(`\\|\\s*${escape(name)}\\b`).test(htmlText);
  }
  const selector = metadata(decorator, 'selector');
  if (!selector) return false;
  return selector.split(',').some((part) => {
    const attrs = [...part.matchAll(/\[([\w-]+)/g)].map((m) => m[1]);
    const classes = [...part.matchAll(/\.([\w-]+)/g)].map((m) => m[1]);
    const element = part.trim().match(/^[\w-]+/);
    if (attrs.length || classes.length) {
      return [...attrs, ...classes].some((a) => new RegExp(`(?<![\\w-])${escape(a)}(?![\\w-])`).test(htmlText));
    }
    return !!element && new RegExp(`<${escape(element[0])}(?![\\w-])`).test(htmlText);
  });
}

for (const sf of sources) {
  if (isTest(sf.fileName)) continue;
  (function visit(n) {
    if (ts.isClassDeclaration(n)) collectClass(n);
    ts.forEachChild(n, visit);
  })(sf);
  if (!opts.fallback) continue;
  for (const st of sf.statements) {
    if (!modifier(st, K.ExportKeyword)) continue;
    if (ts.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (ts.isIdentifier(d.name)) add('export', d, d.name.text, d.name, { short: d.name.text, notes: [] });
      }
    } else if (st.name && ts.isIdentifier(st.name)) {
      const ds = decoratorsOf(st).map(decoratorName);
      if (ds.some((d) => FRAMEWORK.has(d) || d === 'NgModule' || d === 'Module')) continue;
      add('export', st, st.name.text, st.name, {
        short: st.name.text, notes: ds.length ? [`decorated with @${ds.join(', @')}, may be loaded by a glob`] : [],
      });
    }
  }
}

// --------------------------------------------------------------- references
const DECLARES = new Set([K.MethodDeclaration, K.PropertyDeclaration, K.GetAccessor, K.SetAccessor, K.MethodSignature,
  K.PropertySignature, K.ClassDeclaration, K.FunctionDeclaration, K.VariableDeclaration, K.InterfaceDeclaration,
  K.TypeAliasDeclaration, K.EnumDeclaration]);
function isRegistration(node) {
  const arr = node.parent;
  return arr && ts.isArrayLiteralExpression(arr) && arr.parent && ts.isPropertyAssignment(arr.parent) &&
    REGISTER_KEYS.has(arr.parent.name.getText());
}
for (const c of candidates) {
  c.uses = [];
  c.writeOnly = false;
  if ((idCount.get(c.short) || 0) <= 1) continue;   // the name exists only at its own declaration
  const start = c.nameNode.getStart(c.sf);
  for (const r of (service.findReferences(c.sf.fileName, start) || []).flatMap((g) => g.references)) {
    const sf = program.getSourceFile(r.fileName);
    if (!sf || isDts(r.fileName)) continue;
    const n = nodeAt(sf, r.textSpan.start);
    if (DECLARES.has(n.parent.kind) && n.parent.name === n) continue;
    if (ts.findAncestor(n, (a) => ts.isImportDeclaration(a) || ts.isExportDeclaration(a))) continue;
    if (sf === c.sf && r.textSpan.start >= c.node.getStart(sf) && r.textSpan.start < c.node.getEnd()) continue;
    if (c.kind === 'registered' && isRegistration(n)) continue;
    c.uses.push({ sf, pos: r.textSpan.start, write: !!r.isWriteAccess, test: isTest(r.fileName) });
  }
}

// Anything used only by code that is itself dead is dead too, so repeat until nothing changes.
const dead = new Set();
const deadIn = new Map();       // source file -> dead declarations in it
const reachableUses = (c) => c.uses.filter((u) => !u.test && !(deadIn.get(u.sf) || []).some((d) =>
  u.pos >= d.node.getStart(d.sf) && u.pos < d.node.getEnd()));
for (let changed = true; changed;) {
  changed = false;
  for (const c of candidates) {
    if (dead.has(c)) continue;
    const live = reachableUses(c);
    const writeOnly = live.length > 0 && ts.isPropertyDeclaration(c.node) && live.every((u) => u.write);
    if (live.length && !writeOnly) continue;
    c.writeOnly = writeOnly;
    dead.add(c);
    deadIn.set(c.sf, [...(deadIn.get(c.sf) || []), c]);
    changed = true;
  }
}

const findings = [];
for (const c of dead) {
  const notes = [...c.notes];
  const prod = c.uses.filter((u) => !u.test);
  const tests = [...new Set(c.uses.filter((u) => u.test).map((u) => rel(u.sf.fileName)))];
  if (c.writeOnly) notes.push('assigned but never read; check the assigned expressions for side effects');
  else if (prod.length) notes.push(`used only by other dead code (${where(prod[0].sf, prod[0].pos)})`);
  if (tests.length) notes.push(`used only in tests: ${tests.join(', ')}`);
  const dynamic = strings.has(c.short);
  if (dynamic) notes.push('its name also appears as a string, so it may be used dynamically');
  const weak = dynamic || c.notes.length > 0;
  findings.push({
    kind: c.kind, name: c.name, location: where(c.sf, c.nameNode.getStart(c.sf)),
    ...(c.role ? { role: c.role } : {}),
    confidence: weak ? 'low' : c.writeOnly || tests.length ? 'medium' : 'high', notes,
  });
}

// ---------------------------------------------------------- orphan resources
const tokens = new Set();
for (const f of files) if (TEXT.test(f) && fs.statSync(f).size < 5e6) for (const t of read(f).match(/[\w@.~-]+/g) || []) tokens.add(t);
for (const f of files) {
  const base = path.basename(f);
  if (base === 'index.html' || !(MARKUP.test(f) || ASSET.test(f))) continue;
  const stem = base.replace(/\.[^.]+$/, '');
  if (tokens.has(base) || (/\.(css|scss|sass|less)$/i.test(f) && (tokens.has(stem) || tokens.has(stem.replace(/^_/, ''))))) continue;
  findings.push({
    kind: 'resource', name: base, location: rel(f), confidence: ASSET.test(f) ? 'low' : 'medium',
    notes: [ASSET.test(f) ? 'file name appears nowhere; the path may be built at runtime' : 'file name appears nowhere'],
  });
}

// --------------------------------------------- unreachable files (fallback)
if (opts.fallback) {
  const byName = new Map(sources.map((s) => [s.fileName, s]));
  const extra = opts.entry.map((e) => norm(path.resolve(root, e)));
  const isEntry = (s) => /(^|\/)(main|polyfills|test-setup|setup-jest|public-api)\.ts$/.test(s.fileName) ||
    isTest(s.fileName) || /\.config\.[mc]?ts$/.test(s.fileName) ||
    extra.some((e) => s.fileName === e || s.fileName.startsWith(`${e}/`));
  const testOnly = new Set();
  const reach = (starts) => {
    const seen = new Set(starts);
    const queue = [...starts];
    while (queue.length) {
      const sf = queue.pop();
      (function visit(n) {
        let spec;
        if ((ts.isImportDeclaration(n) || ts.isExportDeclaration(n)) && n.moduleSpecifier) spec = n.moduleSpecifier;
        else if (ts.isCallExpression(n) && (n.expression.kind === K.ImportKeyword || n.expression.getText() === 'require')) spec = n.arguments[0];
        else if (ts.isImportEqualsDeclaration(n) && ts.isExternalModuleReference(n.moduleReference)) spec = n.moduleReference.expression;
        if (spec && isStringy(spec)) {
          const r = ts.resolveModuleName(spec.text, sf.fileName, options, ts.sys).resolvedModule;
          const target = r && byName.get(norm(r.resolvedFileName));
          if (target && !seen.has(target)) { seen.add(target); queue.push(target); }
        }
        ts.forEachChild(n, visit);
      })(sf);
    }
    return seen;
  };
  const entries = sources.filter(isEntry);
  const live = reach(entries.filter((s) => !isTest(s.fileName)));
  const withTests = reach(entries);
  for (const s of withTests) if (!live.has(s) && !isTest(s.fileName)) testOnly.add(s);
  if (!entries.some((s) => !isTest(s.fileName))) fail('No entry file found. Pass at least one with --entry.');
  for (const s of sources) {
    if (live.has(s) || isTest(s.fileName)) continue;
    findings.push({
      kind: 'file', name: path.basename(s.fileName), location: rel(s.fileName), confidence: 'medium',
      notes: [testOnly.has(s) ? 'reachable only from tests' : 'not reachable from any entry file'],
    });
  }
}

// ------------------------------------------------------------------- output
findings.sort((a, b) => a.kind.localeCompare(b.kind) || a.location.localeCompare(b.location, undefined, { numeric: true }));
if (opts.json) {
  console.log(JSON.stringify({ root, tsconfig: rel(tsconfig), typescript: ts.version, filesScanned: sources.length, findings }, null, 2));
} else {
  console.log(`Scanned ${sources.length} TypeScript files with TypeScript ${ts.version}. ${findings.length} findings.`);
  for (const f of findings) {
    console.log(`[${f.kind}] ${f.confidence.padEnd(6)} ${f.location}  ${f.name}${f.role ? ` (${f.role})` : ''}${f.notes.length ? `  - ${f.notes.join('; ')}` : ''}`);
  }
}
