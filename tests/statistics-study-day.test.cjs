const { test } = require('node:test');
const assert = require('node:assert/strict');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { openLibraryV48, StudyService } = require('../dist/storage-test.cjs');

for (const hour of [0, 4, 7]) {
  test(`本地学习日 ${hour} 点整切换，训练截断不删除统计`, async () => {
    const root = mkdtempSync(join(tmpdir(), 'study-day-'));
    const boundary = new Date(2026, 10, 1, hour).getTime();
    const now = boundary + 7200000;
    let db;
    try {
      db = (await openLibraryV48(join(root, 'library'), join(root, 'backup'), now)).repository;
      const service = await StudyService.create(db, () => now);
      const config = service.config();
      await service.saveConfig({ ...config, settings: { ...config.settings, dayStartHour: hour, ignoreRevlogsBefore: '2026-11-01' } });
      const parentId = db.create({ kind: 'folder', title: '日切' }).node.id;
      await service.hierarchyChanged();
      const write = db.query('INSERT INTO review_log(event_id,node_id,reviewed_at,rating,algorithm_version,before_state,after_state,details,undone_at) VALUES(?,?,?,?,?,?,?,?,?)');
      for (const offset of [-1, 0, 1, 999, 1000]) {
        const id = db.create({ kind: 'cloze', title: String(offset), parentId, content: 'Q', answer: 'A' }).node.id;
        service.register(id);
        service.setEnabled(id, true);
        const at = boundary + offset;
        write.run(String(offset), id, at, 3, 'anki:historical',
          JSON.stringify({ state: 2, scheduledDays: 21, finalIntervalDays: 21 }), 'null',
          JSON.stringify({ anki: { id: at, type: 1, factor: 2500, time: 1200, lastIvl: 21 } }), null);
        const stats = service.statistics({ folderId: null, span: 'all', filter: { where: 'n.id=?', args: [id] } });
        assert.deepEqual(Object.keys(stats.calendar), [offset < 0 ? '2026-10-31' : '2026-11-01']);
        assert.equal(stats.trueRetention.today.maturePassed, Number(offset >= 0));
      }
      const { trueRetention } = service.statistics({ folderId: null, span: 'all' });
      assert.equal(trueRetention.today.maturePassed, 4);
      assert.equal(trueRetention.yesterday.maturePassed, 1);
    } finally {
      db?.close();
      rmSync(root, { recursive: true, force: true, maxRetries: 3 });
    }
  });
}
