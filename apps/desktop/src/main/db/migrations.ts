export interface Migration {
  version: number;
  statements: string[];
}

export const DB_MIGRATIONS: Migration[] = [
  {
    version: 1,
    statements: [
      `CREATE TABLE IF NOT EXISTS vault_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      ) STRICT;`,

      `CREATE TABLE IF NOT EXISTS field_clocks (
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        field TEXT NOT NULL,
        hlc TEXT NOT NULL,
        PRIMARY KEY (entity_type, entity_id, field)
      ) STRICT;`,

      `CREATE TABLE IF NOT EXISTS leaves (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        plain_text TEXT NOT NULL,
        content_md TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted_at_hlc TEXT
      ) STRICT;`,
      `CREATE INDEX IF NOT EXISTS idx_leaves_updated ON leaves(updated_at DESC);`,

      `CREATE TABLE IF NOT EXISTS yjs_updates (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        leaf_id TEXT NOT NULL,
        update_blob BLOB NOT NULL,
        client_op_id TEXT UNIQUE,
        created_at INTEGER NOT NULL,
        FOREIGN KEY (leaf_id) REFERENCES leaves(id) ON DELETE CASCADE
      ) STRICT;`,
      `CREATE INDEX IF NOT EXISTS idx_yjs_updates_leaf ON yjs_updates(leaf_id, id);`,

      `CREATE TABLE IF NOT EXISTS yjs_snapshots (
        leaf_id TEXT PRIMARY KEY,
        snapshot_blob BLOB NOT NULL,
        state_vector BLOB NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (leaf_id) REFERENCES leaves(id) ON DELETE CASCADE
      ) STRICT;`,

      `CREATE TABLE IF NOT EXISTS desks (
        id TEXT PRIMARY KEY,
        title TEXT NOT NULL,
        flow_mode TEXT NOT NULL,
        parent_desk_id TEXT,
        viewport_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted_at_hlc TEXT
      ) STRICT;`,

      `CREATE TABLE IF NOT EXISTS folios (
        id TEXT PRIMARY KEY,
        desk_id TEXT NOT NULL,
        parent_folio_id TEXT,
        title TEXT NOT NULL,
        tint TEXT NOT NULL,
        x REAL NOT NULL,
        y REAL NOT NULL,
        width REAL NOT NULL,
        height REAL NOT NULL,
        is_collapsed INTEGER NOT NULL,
        order_key TEXT NOT NULL,
        z_index REAL NOT NULL,
        deleted_at_hlc TEXT
      ) STRICT;`,
      `CREATE INDEX IF NOT EXISTS idx_folios_desk ON folios(desk_id);`,

      `CREATE TABLE IF NOT EXISTS placements (
        id TEXT PRIMARY KEY,
        desk_id TEXT NOT NULL,
        leaf_id TEXT NOT NULL,
        folio_id TEXT,
        x REAL NOT NULL,
        y REAL NOT NULL,
        width REAL NOT NULL,
        height REAL NOT NULL,
        is_auto_height INTEGER NOT NULL,
        is_folded INTEGER NOT NULL,
        tint TEXT NOT NULL,
        flow_role TEXT NOT NULL,
        order_key TEXT NOT NULL,
        bridge_note TEXT NOT NULL,
        heading_shift INTEGER NOT NULL,
        z_index REAL NOT NULL,
        deleted_at_hlc TEXT
      ) STRICT;`,
      `CREATE INDEX IF NOT EXISTS idx_placements_desk ON placements(desk_id);`,
      `CREATE INDEX IF NOT EXISTS idx_placements_leaf ON placements(leaf_id);`,

      `CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY,
        desk_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        from_type TEXT NOT NULL,
        from_id TEXT NOT NULL,
        from_side TEXT NOT NULL,
        to_type TEXT NOT NULL,
        to_id TEXT NOT NULL,
        to_side TEXT NOT NULL,
        route_style TEXT NOT NULL,
        label TEXT NOT NULL,
        tint TEXT NOT NULL,
        control_points_json TEXT NOT NULL,
        deleted_at_hlc TEXT
      ) STRICT;`,
      `CREATE INDEX IF NOT EXISTS idx_threads_desk ON threads(desk_id);`,

      `CREATE TABLE IF NOT EXISTS blobs (
        blob_id TEXT PRIMARY KEY,
        mime TEXT NOT NULL,
        size INTEGER NOT NULL,
        filename TEXT NOT NULL,
        is_uploaded INTEGER NOT NULL,
        local_present INTEGER NOT NULL,
        created_at INTEGER NOT NULL
      ) STRICT;`,

      `CREATE TABLE IF NOT EXISTS sync_outbox (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        client_op_id TEXT NOT NULL UNIQUE,
        hlc TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        encryption_mode TEXT NOT NULL DEFAULT 'none',
        key_id TEXT,
        nonce TEXT,
        payload BLOB NOT NULL,
        attempts INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL
      ) STRICT;`,
      `CREATE INDEX IF NOT EXISTS idx_sync_outbox_id ON sync_outbox(id);`,

      `CREATE VIRTUAL TABLE IF NOT EXISTS search_fts USING fts5(
        leaf_id UNINDEXED,
        title,
        body,
        tokenize="unicode61 separators 'ㅤ'"
      );`
    ]
  },
  {
    version: 2,
    statements: [
      `ALTER TABLE leaves ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]';`,
      `ALTER TABLE leaves ADD COLUMN status TEXT NOT NULL DEFAULT 'note';`,
      `ALTER TABLE leaves ADD COLUMN source_id TEXT;`,
      `ALTER TABLE leaves ADD COLUMN source_page INTEGER;`,
      `ALTER TABLE leaves ADD COLUMN source_annotation_id TEXT;`,
      `ALTER TABLE leaves ADD COLUMN daybook_date TEXT;`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_leaves_daybook_date ON leaves(daybook_date) WHERE daybook_date IS NOT NULL AND deleted_at_hlc IS NULL;`,
      `CREATE INDEX IF NOT EXISTS idx_leaves_source ON leaves(source_id) WHERE source_id IS NOT NULL;`,

      `CREATE TABLE IF NOT EXISTS sources (
        id TEXT PRIMARY KEY,
        kind TEXT NOT NULL,
        title TEXT NOT NULL,
        url TEXT,
        blob_id TEXT,
        content_md TEXT NOT NULL,
        content_html TEXT NOT NULL,
        excerpt TEXT NOT NULL,
        page_count INTEGER NOT NULL DEFAULT 0,
        author TEXT NOT NULL DEFAULT '',
        site_name TEXT NOT NULL DEFAULT '',
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted_at_hlc TEXT
      ) STRICT;`,
      `CREATE INDEX IF NOT EXISTS idx_sources_updated ON sources(updated_at DESC);`,

      `CREATE TABLE IF NOT EXISTS annotations (
        id TEXT PRIMARY KEY,
        source_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        page INTEGER NOT NULL DEFAULT 0,
        rotation INTEGER NOT NULL DEFAULT 0,
        rects_json TEXT NOT NULL DEFAULT '[]',
        quote TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '',
        color TEXT NOT NULL DEFAULT 'amber',
        anchor_prefix TEXT NOT NULL DEFAULT '',
        anchor_suffix TEXT NOT NULL DEFAULT '',
        sort_key TEXT NOT NULL,
        leaf_id TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        deleted_at_hlc TEXT,
        FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE
      ) STRICT;`,
      `CREATE INDEX IF NOT EXISTS idx_annotations_source_sort ON annotations(source_id, sort_key);`,
      `CREATE INDEX IF NOT EXISTS idx_annotations_leaf ON annotations(leaf_id) WHERE leaf_id IS NOT NULL;`
    ]
  },
  {
    version: 3,
    statements: [
      `ALTER TABLE leaves ADD COLUMN created_by TEXT NOT NULL DEFAULT 'user';`,
      `ALTER TABLE leaves ADD COLUMN kind TEXT NOT NULL DEFAULT 'note';`,
      `ALTER TABLE leaves ADD COLUMN widget_code TEXT NOT NULL DEFAULT '';`,
      `ALTER TABLE leaves ADD COLUMN widget_data_json TEXT NOT NULL DEFAULT '{}';`,

      `CREATE TABLE IF NOT EXISTS ink_strokes (
        id TEXT PRIMARY KEY,
        desk_id TEXT NOT NULL,
        points_json TEXT NOT NULL,
        color TEXT NOT NULL,
        size REAL NOT NULL,
        opacity REAL NOT NULL DEFAULT 0.92,
        created_at INTEGER NOT NULL,
        deleted_at_hlc TEXT
      ) STRICT;`,
      `CREATE INDEX IF NOT EXISTS idx_ink_strokes_desk ON ink_strokes(desk_id);`
    ]
  },
  {
    version: 4,
    statements: [
      `CREATE TABLE IF NOT EXISTS source_page_ocr (
        source_id TEXT NOT NULL,
        page INTEGER NOT NULL,
        lang TEXT NOT NULL DEFAULT '',
        text TEXT NOT NULL,
        words_json TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (source_id, page),
        FOREIGN KEY (source_id) REFERENCES sources(id) ON DELETE CASCADE
      ) STRICT;`,

      `CREATE VIRTUAL TABLE IF NOT EXISTS source_fts USING fts5(
        source_id UNINDEXED,
        page UNINDEXED,
        title,
        body,
        tokenize="unicode61 separators 'ㅤ'"
      );`,

      `CREATE TABLE IF NOT EXISTS leaf_embeddings (
        leaf_id TEXT PRIMARY KEY,
        model TEXT NOT NULL,
        dims INTEGER NOT NULL,
        content_hash TEXT NOT NULL,
        vector_blob BLOB NOT NULL,
        updated_at INTEGER NOT NULL,
        FOREIGN KEY (leaf_id) REFERENCES leaves(id) ON DELETE CASCADE
      ) STRICT;`,
      `CREATE INDEX IF NOT EXISTS idx_leaf_embeddings_model ON leaf_embeddings(model);`
    ]
  },
  {
    version: 5,
    statements: [
      `CREATE TABLE IF NOT EXISTS staged_remote_fields (
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        field TEXT NOT NULL,
        hlc TEXT NOT NULL,
        value_json TEXT NOT NULL,
        PRIMARY KEY (entity_type, entity_id, field)
      ) STRICT;`
    ]
  },
  {
    version: 6,
    statements: [
      `CREATE TABLE IF NOT EXISTS search_fts_map (
        leaf_id TEXT PRIMARY KEY,
        fts_rowid INTEGER NOT NULL
      ) WITHOUT ROWID, STRICT;`,
      `DELETE FROM search_fts
        WHERE leaf_id IS NULL
           OR CAST(leaf_id AS TEXT) = ''
           OR CAST(leaf_id AS TEXT) NOT IN (
                SELECT id FROM leaves WHERE deleted_at_hlc IS NULL
              )
           OR rowid NOT IN (
                SELECT MAX(rowid) FROM search_fts GROUP BY CAST(leaf_id AS TEXT)
              );`,
      `DELETE FROM search_fts_map;`,
      `INSERT INTO search_fts_map(leaf_id, fts_rowid)
       SELECT CAST(leaf_id AS TEXT), rowid
         FROM search_fts;`
    ]
  }
];
