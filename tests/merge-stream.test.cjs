// 合库时核对普通卡同名保留、目录重排、卡片稳定顺序与失败重试。
const {test} = require('node:test');
const assert = require('node:assert/strict');
const {mkdtempSync, rmSync} = require('node:fs');
const {tmpdir} = require('node:os');
const {join} = require('node:path');
const {Repository, mergeLibraryIntoRepository} = require('../dist/storage-test.cjs');

function setup(t) {
  const root = mkdtempSync(join(tmpdir(), 'kn-merge-stream-'));
  const source = new Repository(join(root, 'source'), join(root, 'src-trash'));
  const target = new Repository(join(root, 'target'), join(root, 'dst-trash'));
  t.after(() => {
    source.close();
    target.close();
    rmSync(root, {recursive: true, force: true});
  });
  const parent = source.create({kind: 'folder', title: '父目录'}).node.id;
  const child = source.create({kind: 'folder', parentId: parent, title: '子目录'}).node.id;
  source.query('UPDATE nodes SET position=-10 WHERE id=?').run(child);
  const add = (title, content) => source.create({parentId: child, kind: 'material', title, content}).node.id;
  const run = () => mergeLibraryIntoRepository(target, source.dataDir, '样本');
  return {source, target, add, run};
}

test('合并保留同位置卡片的顺序、正文和父子归属，普通卡保留同名并按新 ID 区分', t => {
  const {source, target, add, run} = setup(t);
  const dir = target.ensureDefaultFolder();
  for (const title of ['研究', '研究(3)', '研究(4)']) {
    target.create({parentId: dir, kind: 'material', title, content: '已有'});
  }
  const ids = Array.from({length: 12}, (_, i) => add('原题' + i, '段落' + i + '甲'.repeat(8192)));
  for (const id of ids) source.query("UPDATE nodes SET position=7,title='研究' WHERE id=?").run(id);
  const expected = source.query("SELECT content FROM nodes WHERE kind='material' ORDER BY position,id").all();
  const result = run();
  assert.equal(result.cards, ids.length);
  const rows = target.query(`SELECT n.id,n.title,n.content FROM nodes n JOIN nodes c ON n.parent_id=c.id
    JOIN nodes p ON c.parent_id=p.id WHERE p.parent_id=? AND p.title='父目录' AND c.title='子目录'
    AND n.folder_id=c.id ORDER BY n.position`).all(result.folderId);
  assert.deepEqual(rows.map(r => r.content), expected.map(r => r.content));
  assert.deepEqual(rows.map(r => r.title), ids.map(() => '研究'));
  assert.equal(new Set(rows.map(r => r.id)).size, ids.length);
  assert.equal(rows.some(r => ids.includes(r.id)), false);
  assert.equal(target.query('PRAGMA foreign_key_check').get(), undefined);
  assert.equal(source.query("SELECT count(*) n FROM nodes WHERE title='研究'").get().n, ids.length);
});

test('中途写入失败后回滚，重试不重复导入或残留节点', t => {
  const {source, target, add, run} = setup(t);
  add('第一张', '正文一');
  add('第二张', '正文二');
  target.ensureDefaultFolder();
  const before = target.query('SELECT count(*) n FROM nodes').get().n;
  target.db.exec(`CREATE TEMP TRIGGER fail_card BEFORE INSERT ON main.nodes WHEN NEW.title='第二张'
    BEGIN SELECT RAISE(ABORT,'merge-interrupted'); END`);
  assert.throws(run, /merge-interrupted/);
  assert.equal(target.query('SELECT count(*) n FROM nodes').get().n, before);
  target.db.exec('DROP TRIGGER temp.fail_card');
  assert.equal(run().cards, 2);
  assert.equal(target.query("SELECT count(*) n FROM nodes WHERE title IN ('第一张','第二张')").get().n, 2);
  assert.equal(source.query("SELECT count(*) n FROM nodes WHERE title IN ('第一张','第二张')").get().n, 2);
});

test('目录重排按层保留同级顺序，循环目录拒绝合入并可修复后重试', t => {
  const {source, target, run} = setup(t);
  const lookup = title => source.query("SELECT id FROM nodes WHERE title=? AND kind='folder'").get(title).id;
  const parent = lookup('父目录'), child = lookup('子目录');
  source.create({kind:'folder',parentId:parent,title:'兄弟目录'});
  source.create({kind:'folder',parentId:child,title:'孙目录'});
  const prior = source.query('SELECT parent_id FROM nodes WHERE id=?').get(parent).parent_id;
  const move = source.query('UPDATE nodes SET parent_id=? WHERE id=?');
  move.run(child, parent);
  assert.throws(run, /循环/);
  assert.equal(target.query("SELECT COUNT(*) n FROM nodes WHERE title='(样本)'").get().n, 0);
  move.run(prior, parent);
  const result = run();
  assert.equal(result.folders, 4);
  const order = target.query("SELECT title FROM nodes WHERE kind='folder' AND title LIKE '%目录' ORDER BY position").all();
  assert.deepEqual(order.map(row => row.title), ['父目录','子目录','兄弟目录','孙目录']);
});
