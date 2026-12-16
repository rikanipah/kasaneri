const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { Repository, StudyService, DEFAULT_SETTINGS } = require('../dist/storage-test.cjs');

test('改参重排默认关闭，缺省旧配置不开启，用户已保存的选择跨重开保留', async () => {
  const root = mkdtempSync(join(tmpdir(), 'f06-default-'));
  let db;
  try {
    assert.equal(DEFAULT_SETTINGS.rescheduleOnChange, false);
    db = new Repository(root);
    const first = await StudyService.create(db, Date.now);
    const cfg = first.config();
    assert.equal(cfg.settings.rescheduleOnChange, false);
    const legacy = { ...cfg.settings };
    delete legacy.rescheduleOnChange;
    db.setSetting('studySettings', legacy);
    db.close();
    db = new Repository(root);
    const service = await StudyService.create(db, Date.now);
    assert.equal(service.config().settings.rescheduleOnChange, false);
    await service.saveConfig({ ...cfg, settings: { ...cfg.settings, rescheduleOnChange: true } });
    db.close();
    db = new Repository(root);
    const reopened = await StudyService.create(db, Date.now);
    assert.equal(reopened.config().settings.rescheduleOnChange, true);
  } finally {
    db?.close();
    rmSync(root, { recursive: true, force: true, maxRetries: 3 });
  }
});
