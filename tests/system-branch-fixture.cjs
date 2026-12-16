// 构造两端独立的体系树资料库，负责重开和退出清理。
const { mkdtempSync, rmSync } = require('node:fs');
const { join } = require('node:path');
const { tmpdir } = require('node:os');
const { Repository, collectSyncOps, collectSyncIds, applySyncOps } = require('../dist/storage-test.cjs');

function fixture(t) {
  const root = mkdtempSync(join(tmpdir(), 'kn-system-branch-'));
  const open = new Set();
  const connect = name => {
    const db = new Repository(join(root, name, 'library'));
    open.add(db);
    return db;
  };
  const restart = db => {
    open.delete(db);
    db.close();
    const reopened = new Repository(db.dataDir);
    open.add(reopened);
    return reopened;
  };
  t.after(() => {
    for (const db of open) db.close();
    rmSync(root, {recursive: true, force: true});
  });
  const a = connect('source');
  const directory = a.create({kind:'folder', title:'目录'}).node;
  const card = title => a.create({kind:'material', parentId:directory.id, title, content:title}).node;
  const head = card('父'), child = card('子'), tail = card('孙'), other = card('新父'), peer = card('同级');
  const before = a.zones.createContainer('system', '原位置');
  const after = a.zones.createContainer('system', '新位置');
  for (const [node, target] of [[head,before], [child,head.id], [tail,child.id], [other,after], [peer,other.id]]) {
    a.zones.moveCards('system', [node.id], target);
  }
  const nodes = [directory,head,child,tail,other,peer];
  const b = connect('peer');
  b.importData(nodes, 'branch');
  applySyncOps(b, all(a));
  return {a,b,head,child,tail,other,peer,before,after,directory,nodes,connect,restart};
}

const all = db => collectSyncOps(db, collectSyncIds(db,true)).filter(op => op.kind === 'memory');
module.exports = {fixture, all};
