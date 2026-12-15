// Minimal `vscode` stand-in for running the FS provider under plain Node.
class Uri {
  constructor(scheme, authority, path) { this.scheme = scheme; this.authority = authority; this.path = path; }
  static from(o) { return new Uri(o.scheme, o.authority || '', o.path || '/'); }
  static parse(s) { const m = /^([^:]+):\/\/([^/]*)(.*)$/.exec(s); return new Uri(m[1], m[2], m[3] || '/'); }
  static file(p) { return new Uri('file', '', p); }
  with(c) { return new Uri(c.scheme ?? this.scheme, c.authority ?? this.authority, c.path ?? this.path); }
  toString() { return `${this.scheme}://${this.authority}${this.path}`; }
}
class EventEmitter { constructor() { this.l = []; this.event = f => this.l.push(f); } fire(e) { this.l.forEach(f => f(e)); } }
class FSE extends Error { constructor(code, m) { super(m || code); this.code = code; } }
const config = { cacheTtl: 10, persistentShell: true, extraArgs: [] };
module.exports = {
  Uri, EventEmitter, __config: config,
  Disposable: class { constructor(f) { this.dispose = f; } },
  FileType: { Unknown: 0, File: 1, Directory: 2, SymbolicLink: 64 },
  FilePermission: { Readonly: 1 },
  FileChangeType: { Changed: 1, Created: 2, Deleted: 3 },
  FileSystemError: {
    FileNotFound: () => new FSE('FileNotFound'), FileExists: () => new FSE('FileExists'),
    FileNotADirectory: () => new FSE('FileNotADirectory'), FileIsADirectory: () => new FSE('FileIsADirectory'),
    NoPermissions: () => new FSE('NoPermissions'), Unavailable: m => new FSE('Unavailable', m),
  },
  workspace: { getConfiguration: () => ({ get: k => config[k] }), workspaceFolders: [], getWorkspaceFolder: () => undefined },
  window: { showWarningMessage: async () => undefined, terminals: [] },
  ThemeColor: class { constructor(id) { this.id = id; } },
  ThemeIcon: class { constructor(id, color) { this.id = id; this.color = color; } },
  commands: { executeCommand: async () => undefined },
};
