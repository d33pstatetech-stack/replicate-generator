const COLUMNS = ['name','description','category','family','group_of','cost','cost_currency','dynamic_pricing',
  'endpoint','playground_url','run_count','is_official','version_id'];
export const RETRY_SECONDS = 7200;

// Keep generated_at as the last successful sync. Use a timed marker in the
// existing provenance field so this works even before any D1 migration.
export async function claimRefresh(DB) {
  const { meta } = await DB.prepare(`INSERT INTO replicate_catalog_meta (id, source, generated_at)
    VALUES (1, 'refresh:' || datetime('now') || '|', NULL)
    ON CONFLICT(id) DO UPDATE SET source = 'refresh:' || datetime('now') || '|' ||
      CASE WHEN substr(source, 1, 8) = 'refresh:' THEN substr(source, 29) ELSE coalesce(source, '') END
    WHERE (generated_at IS NULL OR datetime(generated_at) <= datetime('now', ?))
      AND (substr(coalesce(source, ''), 1, 8) <> 'refresh:' OR
        datetime(substr(source, 9, 19)) <= datetime('now', '-30 minutes'))`).bind(`-${RETRY_SECONDS} seconds`).run();
  return meta.changes === 1;
}

export async function releaseRefresh(DB) {
  try {
    await DB.prepare("UPDATE replicate_catalog_meta SET source = substr(source, 29) WHERE id = 1 AND substr(source, 1, 8) = 'refresh:'").run();
  } catch { /* quota outage; marker expires */ }
}

export async function writeCatalogDelta(DB, models, preserve = []) {
  if (!models.length) throw new Error('Empty catalog; existing models were kept.');
  const { results: existing } = await DB.prepare(`SELECT id, ${COLUMNS.join(', ')} FROM models WHERE provider = 'replicate'`).all();
  const current = new Map(existing.map(r => [r.id, r]));
  const desiredSchemas = new Map();
  const knownSchemaChanges = new Set();
  const encoder = new TextEncoder();
  const batches = [[]];
  let bytes = 0;
  function add(sql, ...args) {
    const size = sql.length + encoder.encode(JSON.stringify(args)).length;
    let batch = batches.at(-1);
    if (batch.length && (batch.length >= 250 || bytes + size > 400_000)) {
      batch = [];
      batches.push(batch);
      bytes = 0;
    }
    batch.push(DB.prepare(sql).bind(...args));
    bytes += size;
  }
  const changes = { inserted_models:0, updated_models:0, removed_models:0, changed_schemas:0, removed_schemas:0 };
  for (const m of models) {
    const values = [m.name, m.description, m.collections[0] || '', m.group_of, m.group_of, 0, 'USD', 0,
      `/v1/models/${m.name}/predictions`, m.url, m.run_count || 0, m.is_official ? 1 : 0, m.version];
    const stored = current.get(m.name);
    current.delete(m.name);
    if (!stored) {
      add(`INSERT INTO models (id, provider, ${COLUMNS.join(', ')}) VALUES (?, 'replicate', ${values.map(()=>'?').join(', ')})`, m.name, ...values);
      changes.inserted_models++;
    } else {
      const delta = COLUMNS.flatMap((col,i) => stored[col] === values[i] ? [] : [[col, values[i]]]);
      if (delta.length) {
        add(`UPDATE models SET ${delta.map(([col])=>`${col} = ?`).join(', ')}, updated_at = datetime('now')
          WHERE provider = 'replicate' AND id = ?`, ...delta.map(([,value])=>value), m.name);
        changes.updated_models++;
      }
      if (stored.version_id !== m.version) knownSchemaChanges.add(m.name);
    }
    if (m.schema) desiredSchemas.set(m.name, JSON.stringify(m.schema));
  }
  for (const id of preserve) current.delete(id);
  const removedSchemas = [];
  let cursor = '';
  let reads = 0;
  let withParams = desiredSchemas.size;
  const writeSchema = (id,json) => {
    add(`INSERT INTO replicate_model_schemas (model_id, schema_json) VALUES (?, ?)
      ON CONFLICT(model_id) DO UPDATE SET schema_json = excluded.schema_json, updated_at = datetime('now')`, id, json);
    changes.changed_schemas++;
  };
  while (true) {
    const { results } = await DB.prepare(`SELECT model_id, schema_json FROM replicate_model_schemas s
      WHERE s.model_id > ? AND EXISTS (SELECT 1 FROM models m WHERE m.id = s.model_id AND m.provider = 'replicate')
      ORDER BY s.model_id LIMIT 200`).bind(cursor).all();
    reads++;
    for (const row of results) {
      const next = desiredSchemas.get(row.model_id);
      if (next !== undefined) {
        if (next !== row.schema_json) writeSchema(row.model_id,next);
        desiredSchemas.delete(row.model_id);
      } else if (current.has(row.model_id) || knownSchemaChanges.has(row.model_id)) removedSchemas.push(row.model_id);
      else withParams++;
    }
    if (results.length < 200) break;
    cursor = results.at(-1).model_id;
  }
  for (const [id,json] of desiredSchemas) writeSchema(id,json);
  const remove = (table, where, ids) => {
    for (let i=0;i<ids.length;i+=200) add(`DELETE FROM ${table} WHERE ${where} IN (SELECT value FROM json_each(?))`, JSON.stringify(ids.slice(i,i+200)));
  };
  remove('replicate_model_schemas', 'model_id', removedSchemas);
  remove('models', "provider = 'replicate' AND id", [...current.keys()]);
  changes.removed_models = current.size;
  changes.removed_schemas = removedSchemas.length;
  const total = existing.length + changes.inserted_models - changes.removed_models;
  add(`UPDATE replicate_catalog_meta SET model_count = ?, schema_count = ?,
    official_count = (SELECT count(*) FROM models WHERE provider = 'replicate' AND is_official = 1),
    source = 'replicate /v1/collections union + EXTRA_MODELS (runtime sync)', generated_at = datetime('now') WHERE id = 1`, total, withParams);
  if (reads + batches.length > 44) throw new Error('Catalog delta exceeds the D1 request budget; existing catalog kept.');
  for (const batch of batches) await DB.batch(batch);
  return { total, with_params: withParams, added: total - existing.length, previous: existing.length, changes };
}
