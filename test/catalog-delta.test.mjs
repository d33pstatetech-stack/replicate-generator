import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import worker from '../src/worker.js';

function fixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(readFileSync(new URL('../migrations/0002_replicate_catalog.sql', import.meta.url), 'utf8'));
  db.exec(`INSERT INTO models (id,name,provider) VALUES ('local/app','Local App','local');
    CREATE TABLE audit (kind TEXT, id TEXT);
    CREATE TRIGGER m_i AFTER INSERT ON models BEGIN INSERT INTO audit VALUES ('insert', NEW.id); END;
    CREATE TRIGGER m_u AFTER UPDATE ON models BEGIN INSERT INTO audit VALUES ('update', NEW.id); END;
    CREATE TRIGGER m_d AFTER DELETE ON models BEGIN INSERT INTO audit VALUES ('delete', OLD.id); END;
    CREATE TRIGGER s_u AFTER UPDATE ON replicate_model_schemas BEGIN INSERT INTO audit VALUES ('schema update', NEW.model_id); END;
    CREATE TRIGGER s_d AFTER DELETE ON replicate_model_schemas BEGIN INSERT INTO audit VALUES ('schema delete', OLD.model_id); END;`);
  const prepare = (sql, args=[]) => ({ bind: (...values) => prepare(sql, values),
    all: async () => ({ results: db.prepare(sql).all(...args) }), run: async () => ({ meta: db.prepare(sql).run(...args) }) });
  const DB = { prepare, async batch(list) { db.exec('BEGIN'); try { const out = []; for (const s of list) out.push(await s.run()); db.exec('COMMIT'); return out; } catch (e) { db.exec('ROLLBACK'); throw e; } } };
  return { db, sync: () => worker.fetch(new Request('http://localhost/api/sync', { method:'POST' }), { DB, REPLICATE_API_TOKEN: 'fixture' }),
    expire: () => db.exec("UPDATE replicate_catalog_meta SET generated_at=datetime('now','-3 hours'); DELETE FROM audit;") };
}

test('identical catalog is not rewritten, failures preserve rows, and counters only update one model', async t => {
  const f = fixture();
  const models = ['steady','change','retire'].map(name=>({owner:'owner',name,latest_version:{id:'version',openapi_schema:{components:{schemas:{Input:{properties:{steps:{type:'integer'}}}}}}}}));
  let failure = false;
  const upstream = t.mock.method(globalThis,'fetch',async url => {
    if (url.includes('/models/')) return new Response(null,{status:404});
    if (url.endsWith('/collections')) return Response.json({results:[{slug:'text-to-image'}]});
    return failure ? new Response(null,{status:503}) : Response.json({models});
  });
  const first = await f.sync();
  assert.equal(first.status,200,await first.clone().text());
  assert.equal((await f.sync()).status,429);
  assert.equal(upstream.mock.callCount(),5);
  f.expire();
  assert.equal((await f.sync()).status,200);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM audit').get().n,0);
  f.expire();
  failure=true;
  assert.equal((await f.sync()).status,502);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM models').get().n,4);
  failure=false;
  models[1].run_count=4;
  models.pop();
  const delta=await f.sync();
  assert.equal(delta.status,200,await delta.clone().text());
  assert.deepEqual((await delta.json()).changes,{inserted_models:0,updated_models:1,removed_models:1,changed_schemas:0,removed_schemas:1});
  assert.deepEqual(f.db.prepare('SELECT kind,id FROM audit ORDER BY rowid').all().map(r=>[r.kind,r.id]),
    [['update','owner/change'],['schema delete','owner/retire'],['delete','owner/retire']]);
});
