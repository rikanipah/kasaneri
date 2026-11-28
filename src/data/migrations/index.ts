import { t } from '../../core/i18n';
import {titleFrom} from '../../core/card';
import {LIBRARY_SCHEMA_VERSION} from '../../core/library-schema';
import {migrateMemoryPrerequisites} from './migrate-memory-prerequisites';
import type {Repository} from '../database';
import {migrateStudy} from './migrate-study';
import {migrateDecks} from './migrate-decks';
import {migrateAnki} from './migrate-anki';
import {migrateWorkflow} from './migrate-workflow';
import {migrateContentSync} from './migrate-content-sync';

export function migrateLibrary(repository:Repository):void{
  const version = Number(repository.query('PRAGMA user_version').get()!.user_version);
  if (version > LIBRARY_SCHEMA_VERSION) throw Error(t('这个资料库来自更新版本，请先更新程序。'));
  repository.db.exec('PRAGMA journal_mode=WAL; PRAGMA foreign_keys=ON; PRAGMA busy_timeout=5000; PRAGMA synchronous=NORMAL;');
  if (!version) {
    repository.transaction(() => {
      repository.db.exec(`
        CREATE TABLE nodes(
          id TEXT PRIMARY KEY,
          parent_id TEXT REFERENCES nodes(id) DEFERRABLE INITIALLY DEFERRED,
          source_id TEXT REFERENCES nodes(id) DEFERRABLE INITIALLY DEFERRED,
          kind TEXT NOT NULL CHECK(kind IN ('folder','topic','material','cloze')),
          title TEXT NOT NULL,
          content TEXT NOT NULL DEFAULT '',
          answer TEXT NOT NULL DEFAULT '',
          anchor TEXT,
          position INTEGER NOT NULL,
          revision INTEGER NOT NULL DEFAULT 0,
          metadata TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          deleted_at TEXT
        );
        CREATE INDEX nodes_parent_order ON nodes(parent_id, deleted_at, position, id);
        CREATE INDEX nodes_source ON nodes(source_id, deleted_at);
        CREATE INDEX nodes_position ON nodes(position);
        CREATE TABLE settings(key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE assets(id TEXT PRIMARY KEY, filename TEXT NOT NULL, mime TEXT NOT NULL,
          size INTEGER NOT NULL, relative_path TEXT NOT NULL);
        CREATE TABLE creation_undo(node_id TEXT PRIMARY KEY REFERENCES nodes(id),
          parent_id TEXT, fingerprint TEXT NOT NULL, anchor TEXT, undone_at TEXT);
        CREATE VIRTUAL TABLE nodes_fts USING fts5(title,content,answer,content='nodes',content_rowid='rowid',tokenize='unicode61');
        CREATE TRIGGER nodes_fts_insert AFTER INSERT ON nodes BEGIN
          INSERT INTO nodes_fts(rowid,title,content,answer) VALUES(new.rowid,new.title,new.content,new.answer);
        END;
        CREATE TRIGGER nodes_fts_update AFTER UPDATE OF title,content,answer ON nodes BEGIN
          INSERT INTO nodes_fts(nodes_fts,rowid,title,content,answer) VALUES('delete',old.rowid,old.title,old.content,old.answer);
          INSERT INTO nodes_fts(rowid,title,content,answer) VALUES(new.rowid,new.title,new.content,new.answer);
        END;
        PRAGMA user_version=1;
      `);
    });
  }
  repository.db.exec('CREATE INDEX IF NOT EXISTS nodes_position ON nodes(position);');
  if(version<2)repository.transaction(()=>{
    repository.db.exec(`
      CREATE TABLE review_cards(
        node_id TEXT PRIMARY KEY REFERENCES nodes(id),
        algorithm TEXT NOT NULL, algorithm_version TEXT NOT NULL,
        state TEXT NOT NULL, due_at INTEGER, enabled INTEGER NOT NULL DEFAULT 1,
        revision INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL
      );
      CREATE INDEX review_due ON review_cards(enabled,due_at,node_id);
      CREATE TABLE review_log(
        event_id TEXT PRIMARY KEY, node_id TEXT NOT NULL REFERENCES nodes(id),
        reviewed_at INTEGER NOT NULL, rating INTEGER NOT NULL CHECK(rating BETWEEN 1 AND 4),
        algorithm_version TEXT NOT NULL, before_state TEXT NOT NULL, after_state TEXT NOT NULL,
        details TEXT NOT NULL DEFAULT '{}', undone_at INTEGER
      );
      CREATE INDEX review_log_card_time ON review_log(node_id,reviewed_at);
      CREATE TABLE external_links(
        node_id TEXT NOT NULL REFERENCES nodes(id), system TEXT NOT NULL, external_id TEXT NOT NULL,
        details TEXT NOT NULL DEFAULT '{}', PRIMARY KEY(node_id,system), UNIQUE(system,external_id)
      );
      PRAGMA user_version=2;
    `);
  });
  if(version<3)repository.transaction(()=>migrateStudy(repository));
  if(version<4)repository.transaction(()=>migrateDecks(repository));
  if(version<5)repository.transaction(()=>migrateAnki(repository));
  if(version<6)repository.transaction(()=>migrateWorkflow(repository));
  if(version<7)repository.transaction(()=>{
    repository.db.exec('ALTER TABLE reading_state ADD COLUMN reading_position INTEGER NOT NULL DEFAULT 0;PRAGMA user_version=7;');
  });
  if(version<8)repository.transaction(()=>{
    repository.db.exec(`
      CREATE TABLE IF NOT EXISTS trash(
        node_id TEXT PRIMARY KEY,
        deleted_at INTEGER NOT NULL,
        parent_id TEXT,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        restored_at INTEGER,
        purged_at INTEGER
      );
      CREATE INDEX IF NOT EXISTS trash_time ON trash(deleted_at);
      CREATE INDEX IF NOT EXISTS trash_parent ON trash(parent_id);
      PRAGMA user_version=8;
    `);
  });
  if(version<9)repository.transaction(()=>{
    repository.db.exec('ALTER TABLE reading_state ADD COLUMN postponed_at INTEGER NOT NULL DEFAULT 0;PRAGMA user_version=9;');
  });
  if(version<10)repository.transaction(()=>repository.db.exec(`
    CREATE TABLE card_relations(
      parent_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
      child_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
      kind TEXT NOT NULL CHECK(kind IN ('memory','related')),
      PRIMARY KEY(parent_id,child_id,kind),
      CHECK(parent_id<>child_id),
      CHECK(kind<>'related' OR parent_id<child_id)
    ) WITHOUT ROWID;
    CREATE INDEX card_relations_child ON card_relations(child_id,kind,parent_id);
    PRAGMA user_version=10;
  `));
  if(version<11)repository.transaction(()=>repository.db.exec(`
    CREATE TABLE card_dependency_overrides(
      prerequisite_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
      dependent_id TEXT NOT NULL REFERENCES nodes(id) ON DELETE CASCADE,
      mode TEXT NOT NULL CHECK(mode IN ('require','ignore')),
      PRIMARY KEY(prerequisite_id,dependent_id),
      CHECK(prerequisite_id<>dependent_id)
    ) WITHOUT ROWID;
    CREATE INDEX card_dependency_by_dependent ON card_dependency_overrides(dependent_id,prerequisite_id);
    PRAGMA user_version=11;
  `));
  if(version<12)repository.transaction(()=>migrateContentSync(repository));
  if(version<13)repository.transaction(()=>migrateMemoryPrerequisites(repository));
  if(version<14)repository.transaction(()=>{
    const columns=new Set(repository.query('PRAGMA table_info(nodes)').all().map(row=>String(row.name)));
    if(!columns.has('content_objects'))repository.db.exec("ALTER TABLE nodes ADD COLUMN content_objects TEXT NOT NULL DEFAULT '[]'");
    if(!columns.has('answer_objects'))repository.db.exec("ALTER TABLE nodes ADD COLUMN answer_objects TEXT NOT NULL DEFAULT '[]'");
    repository.db.exec(`
      CREATE TRIGGER IF NOT EXISTS sync_content_attachment_update AFTER UPDATE OF content_objects,answer_objects ON nodes
      WHEN old.content_objects IS NOT new.content_objects OR old.answer_objects IS NOT new.answer_objects
      BEGIN
        INSERT INTO sync_content_dirty SELECT new.id WHERE NOT EXISTS(SELECT 1 FROM sync_content_dirty WHERE node_id=new.id);
      END;
      PRAGMA user_version=14;
    `);
  });
  if(version<15)repository.transaction(()=>{
    const columns=new Set(repository.query('PRAGMA table_info(review_cards)').all().map(row=>String(row.name)));
    if(!columns.has('buried_until'))repository.db.exec('ALTER TABLE review_cards ADD COLUMN buried_until INTEGER NOT NULL DEFAULT 0');
    if(!columns.has('learning_step'))repository.db.exec('ALTER TABLE review_cards ADD COLUMN learning_step INTEGER NOT NULL DEFAULT 0');
    if(!columns.has('day_learning'))repository.db.exec('ALTER TABLE review_cards ADD COLUMN day_learning INTEGER NOT NULL DEFAULT 0');
    repository.db.exec(`
      CREATE INDEX IF NOT EXISTS review_buried ON review_cards(buried_until);
      PRAGMA user_version=15;
    `);
  });
  if(version<16)repository.transaction(()=>{
    const columns=new Set(repository.query('PRAGMA table_info(reading_state)').all().map(row=>String(row.name)));
    if(!columns.has('buried_until'))repository.db.exec('ALTER TABLE reading_state ADD COLUMN buried_until INTEGER NOT NULL DEFAULT 0');
    repository.db.exec(`
      CREATE INDEX IF NOT EXISTS reading_buried ON reading_state(buried_until);
      PRAGMA user_version=16;
    `);
  });
  if(version<17)repository.transaction(()=>{
    const now=new Date(),boundary=new Date(now);
    boundary.setHours(4,0,0,0);
    if(boundary.getTime()>now.getTime())boundary.setDate(boundary.getDate()-1);
    boundary.setDate(boundary.getDate()+1);
    repository.query('UPDATE review_cards SET learning_step=COALESCE(json_extract(state,\'$.learningStep\'),0)').run();
    repository.query('UPDATE review_cards SET day_learning=CASE WHEN stage IN(1,3) AND due_at>=? THEN 1 ELSE 0 END').run(boundary.getTime());
    repository.db.exec('PRAGMA user_version=17;');
  });
  if(version<18)repository.transaction(()=>{
    repository.query('UPDATE review_cards SET learning_step=COALESCE(json_extract(state,\'$.learningStep\'),0)').run();
    repository.db.exec('PRAGMA user_version=18;');
  });
  if(version<19)repository.transaction(()=>repository.db.exec(`
    CREATE TABLE IF NOT EXISTS settings_meta(
      key TEXT PRIMARY KEY,
      updated_at INTEGER NOT NULL,
      device_id TEXT NOT NULL,
      value_hash TEXT NOT NULL,
      ancestors TEXT NOT NULL DEFAULT '[]'
    );
    PRAGMA user_version=19;
  `));
  if(version<20)repository.transaction(()=>{
    const stored=repository.getSetting('shortcuts');
    if(stored&&typeof stored==='object'){
      const current=stored as Record<string,string>;
      if(current.extract==='Alt+A'&&current.blank==='Alt+D'){
        repository.setSetting('shortcuts',{...current,extract:'Alt+D',blank:'Alt+A'});
      }
    }
    repository.db.exec('PRAGMA user_version=20;');
  });
  if(version<21)repository.transaction(()=>{
    const versionColumns=new Set(repository.query('PRAGMA table_info(sync_content_versions)').all().map(row=>String(row.name)));
    if(!versionColumns.has('seq'))repository.db.exec('ALTER TABLE sync_content_versions ADD COLUMN seq INTEGER');
    repository.db.exec(`
      UPDATE sync_content_versions SET seq=rowid WHERE seq IS NULL;
      CREATE UNIQUE INDEX IF NOT EXISTS sync_content_seq ON sync_content_versions(seq);
      CREATE TABLE IF NOT EXISTS sync_content_peer_seq(
        device_id TEXT PRIMARY KEY,index_id TEXT NOT NULL,seq INTEGER NOT NULL
      );
      PRAGMA user_version=21;
    `);
  });
  if(version<22)repository.transaction(()=>{
    const columns=new Set(repository.query('PRAGMA table_info(card_relations)').all().map(row=>String(row.name)));
    if(!columns.has('source_id'))repository.db.exec('ALTER TABLE card_relations ADD COLUMN source_id TEXT REFERENCES nodes(id) ON DELETE CASCADE');
    if(!columns.has('anchor'))repository.db.exec('ALTER TABLE card_relations ADD COLUMN anchor TEXT');
    const defaults=[...new Set(['未命名主题',t('未命名主题')])];
    const topics=repository.query(`SELECT id,content FROM nodes WHERE kind='topic' AND deleted_at IS NULL AND title IN (${defaults.map(()=>'?').join(',')})`)
      .all(...defaults) as Array<{id:string;content:string}>;
    for(const topic of topics){
      const plain=topic.content.replace(/!\[[^\]]*\]\([^)]*\)/g,' ').replace(/\[[^\]]*asset:[^\]]*\]/g,' ');
      const title=titleFrom(plain);
      if(!title||title===t('未命名')||defaults.includes(title))continue;
      repository.query("UPDATE nodes SET title=?,updated_at=? WHERE id=? AND kind='topic' AND deleted_at IS NULL")
        .run(title,new Date().toISOString(),topic.id);
    }
    repository.db.exec('PRAGMA user_version=22;');
  });
  if(version<23)repository.transaction(()=>{
    const rows=repository.query(`SELECT id,kind,title,content,answer FROM nodes
      WHERE deleted_at IS NULL AND kind IN ('topic','material','cloze')`)
      .all() as Array<{id:string;kind:string;title:string;content:string;answer:string}>;
    const stripAttachments=(text:string)=>text.replace(/!\[[^\]]*\]\([^)]*\)/g,' ').replace(/\[[^\]]*asset:[^\]]*\]/g,' ');
    const now=new Date().toISOString();
    for(const row of rows){
      let before:string,after:string;
      if(row.kind==='cloze'){
        if(!row.answer.trim())continue;
        before=t('检测 · {0}',titleFrom(row.answer,100));after=t('检测 · {0}',titleFrom(row.answer,20));
      }else{
        before=titleFrom(stripAttachments(row.content),100);after=titleFrom(stripAttachments(row.content),20);
      }
      if(!before||row.title!==before||after===row.title)continue;
      repository.query('UPDATE nodes SET title=?,updated_at=? WHERE id=?').run(after,now,row.id);
    }
    repository.db.exec('PRAGMA user_version=23;');
  });
  if(version<24)repository.transaction(()=>{
    const rows=repository.query(`SELECT id,kind,title,content,answer FROM nodes
      WHERE deleted_at IS NULL AND kind IN ('topic','material','cloze')`)
      .all() as Array<{id:string;kind:string;title:string;content:string;answer:string}>;
    const norm=(text:string)=>text.replace(/!\[[^\]]*\]\([^)]*\)/g,' ').replace(/\[[^\]]*asset:[^\]]*\]/g,' ').replace(/\s+/gu,' ').trim();
    const now=new Date().toISOString();
    for(const row of rows){
      const chars=Array.from(row.title);
      if(chars.length<=20)continue;
      const stem=chars.slice(0,20).join('');
      const bodies=row.kind==='cloze'?[norm(row.answer),norm(row.content)]:[norm(row.content)];
      if(!bodies.some(body=>body.startsWith(stem)))continue;
      repository.query('UPDATE nodes SET title=?,updated_at=? WHERE id=?').run(stem,now,row.id);
    }
    repository.db.exec('PRAGMA user_version=24;');
  });
  if(version<25)repository.transaction(()=>{
    const rows=repository.query(`SELECT id,kind,title,content,answer FROM nodes
      WHERE deleted_at IS NULL AND kind IN ('topic','material','cloze')`)
      .all() as Array<{id:string;kind:string;title:string;content:string;answer:string}>;
    const norm=(text:string)=>text.replace(/!\[[^\]]*\]\([^)]*\)/g,' ').replace(/\[[^\]]*asset:[^\]]*\]/g,' ').replace(/\s+/gu,' ').trim();
    const label=t('检测 · {0}','');
    const now=new Date().toISOString();
    for(const row of rows){
      const prefix=row.kind==='cloze'&&row.title.startsWith(label)?label:'';
      const core=prefix?row.title.slice(prefix.length):row.title;
      const body=row.kind==='cloze'?norm(row.answer||row.content):norm(row.content);
      if(!body)continue;
      const chars=Array.from(body);
      const auto=body.startsWith(core)||core.startsWith(chars.slice(0,40).join(''))
        ||Array.from(core).slice(0,20).join('')===chars.slice(0,20).join('');
      if(!auto)continue;
      const next=prefix+chars.slice(0,40).join('');
      if(next===row.title)continue;
      repository.query('UPDATE nodes SET title=?,updated_at=? WHERE id=?').run(next,now,row.id);
    }
    repository.db.exec('PRAGMA user_version=25;');
  });
  const metaColumns=new Set(repository.query('PRAGMA table_info(settings_meta)').all().map(row=>String(row.name)));
  if(metaColumns.size>0&&!metaColumns.has('ancestors'))
    repository.db.exec("ALTER TABLE settings_meta ADD COLUMN ancestors TEXT NOT NULL DEFAULT '[]'");


}
