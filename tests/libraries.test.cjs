const test = require('node:test');
const assert = require('node:assert/strict');
const { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const {
  DEFAULT_LIBRARY_ID,
  createLibraryEntry,
  isLibrarySyncEnabled,
  readLibraryRegistry,
  registerLibraryAtPath,
  removeLibraryEntry,
  renameLibraryEntry,
  resolveLibraryPaths,
  setActiveLibrary,
  setLibrarySyncEnabled,
} = require('../dist/storage-test.cjs');

test('多库注册表：默认库兼容、新建重名顺延、切换、重命名与安全删除', () => {
  const root = mkdtempSync(join(tmpdir(), 'kn-libraries-test-'));
  const dataDir = join(root, 'data');
  const stateDir = join(root, 'state');
  try {
    // 1. 首次读取无注册表文件时返回内置默认库，路径完全兼容老版单库布局
    const initial = readLibraryRegistry(stateDir);
    assert.equal(initial.activeId, DEFAULT_LIBRARY_ID);
    assert.equal(initial.libraries.length, 1);
    assert.equal(initial.libraries[0].id, DEFAULT_LIBRARY_ID);
    const defaultPaths = resolveLibraryPaths(dataDir, DEFAULT_LIBRARY_ID);
    assert.equal(defaultPaths.libraryDir, join(dataDir, 'library'));
    assert.equal(defaultPaths.trashDir, join(dataDir, 'trash'));

    // 2. 新建独立库：创建隔离目录，遇重名自动顺延 (2)(3)
    const first = createLibraryEntry(stateDir, dataDir, '英语');
    assert.equal(first.created.name, '英语');
    assert.ok(existsSync(resolveLibraryPaths(dataDir, first.created.id).libraryDir));
    const second = createLibraryEntry(stateDir, dataDir, '英语');
    assert.equal(second.created.name, '英语(2)');
    assert.notEqual(second.created.id, first.created.id);

    // 3. 重命名：重名自动顺延，重命名为自身保持不变
    const renamed = renameLibraryEntry(stateDir, second.created.id, '英语');
    assert.equal(renamed.entry.name, '英语(2)');
    const renamedSelf = renameLibraryEntry(stateDir, first.created.id, '英语');
    assert.equal(renamedSelf.entry.name, '英语');

    // 4. 切换活跃库与删除保护（不能删默认库，不能删当前活跃库）
    const switched = setActiveLibrary(stateDir, first.created.id);
    assert.equal(switched.activeId, first.created.id);
    assert.throws(() => removeLibraryEntry(stateDir, dataDir, DEFAULT_LIBRARY_ID), /默认库/);
    assert.throws(() => removeLibraryEntry(stateDir, dataDir, first.created.id), /正在使用/);

    // 5. 删除非活跃库并清理其目录
    const secondDir = resolveLibraryPaths(dataDir, second.created.id).libraryDir;
    assert.ok(existsSync(secondDir));
    const afterRemove = removeLibraryEntry(stateDir, dataDir, second.created.id);
    assert.equal(afterRemove.libraries.some(item => item.id === second.created.id), false);
    assert.equal(existsSync(secondDir), false);

    // 6. 自由外部路径：新建与登记已有资料库文件夹，移除清单时不误删外部文件夹
    const externalDir = join(root, 'my-custom-vault');
    const extCreated = createLibraryEntry(stateDir, dataDir, '外部库', externalDir);
    assert.equal(extCreated.created.path, externalDir);
    assert.equal(resolveLibraryPaths(dataDir, extCreated.created).libraryDir, externalDir);
    writeFileSync(join(externalDir, 'library.sqlite'), '');
    const reused = registerLibraryAtPath(stateDir, dataDir, externalDir, undefined, true);
    assert.equal(reused.entry.id, extCreated.created.id);
    removeLibraryEntry(stateDir, dataDir, extCreated.created.id);
    assert.ok(existsSync(externalDir), '移除外部自由路径资料库只移出清单，不删用户目录');

    // 7. 按库选择同步：默认开启，支持按库独立关闭与重新开启并持久化
    const beforeSync = readLibraryRegistry(stateDir);
    assert.equal(isLibrarySyncEnabled(beforeSync, DEFAULT_LIBRARY_ID), true);
    assert.equal(isLibrarySyncEnabled(beforeSync, first.created.id), true);
    setLibrarySyncEnabled(stateDir, DEFAULT_LIBRARY_ID, false);
    const afterDisable = readLibraryRegistry(stateDir);
    assert.equal(isLibrarySyncEnabled(afterDisable, DEFAULT_LIBRARY_ID), false);
    assert.equal(isLibrarySyncEnabled(afterDisable, first.created.id), true);
    setLibrarySyncEnabled(stateDir, DEFAULT_LIBRARY_ID, true);
    assert.equal(isLibrarySyncEnabled(readLibraryRegistry(stateDir), DEFAULT_LIBRARY_ID), true);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
