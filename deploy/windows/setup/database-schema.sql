-- Fingerprint structural PostgreSQL metadata without reading application rows.
-- Keep the projection independent of object owners, OIDs, and physical storage.
WITH objects AS (
  SELECT 'relation' AS kind, c.relname AS name, '' AS member,
         json_build_array(c.relkind, c.relrowsecurity, c.relforcerowsecurity,
           CASE WHEN c.relkind IN ('v','m') THEN pg_get_viewdef(c.oid, false) END) AS value
    FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND c.relname <> '_prisma_migrations'
     AND c.relkind IN ('r','p','v','m','f','S')
  UNION ALL
  SELECT 'column', c.relname, a.attname,
         json_build_array(a.attnum, format_type(a.atttypid, a.atttypmod), a.attnotnull,
           a.attidentity, a.attgenerated, pg_get_expr(d.adbin, d.adrelid, false),
           CASE WHEN a.attcollation <> t.typcollation THEN col.collname END)
    FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid
    JOIN pg_namespace n ON n.oid = c.relnamespace
    JOIN pg_type t ON t.oid = a.atttypid
    LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
    LEFT JOIN pg_collation col ON col.oid = a.attcollation
   WHERE n.nspname = 'public' AND c.relname <> '_prisma_migrations'
     AND c.relkind IN ('r','p','v','m','f') AND a.attnum > 0 AND NOT a.attisdropped
  UNION ALL
  SELECT 'constraint', r.relname, c.conname, json_build_array(c.convalidated, pg_get_constraintdef(c.oid, false))
    FROM pg_constraint c JOIN pg_class r ON r.oid = c.conrelid
    JOIN pg_namespace n ON n.oid = r.relnamespace
   WHERE n.nspname = 'public' AND r.relname <> '_prisma_migrations' AND c.contype <> 'n'
  UNION ALL
  SELECT 'index', r.relname, i.relname, json_build_array(x.indisvalid, x.indisready, pg_get_indexdef(i.oid, 0, false))
    FROM pg_index x JOIN pg_class r ON r.oid = x.indrelid JOIN pg_class i ON i.oid = x.indexrelid
    JOIN pg_namespace n ON n.oid = r.relnamespace
   WHERE n.nspname = 'public' AND r.relname <> '_prisma_migrations'
  UNION ALL
  SELECT 'enum', t.typname, '', to_json(array_agg(e.enumlabel ORDER BY e.enumsortorder))
    FROM pg_enum e JOIN pg_type t ON t.oid = e.enumtypid JOIN pg_namespace n ON n.oid = t.typnamespace
   WHERE n.nspname = 'public' GROUP BY t.typname
  UNION ALL
  SELECT 'routine', p.proname, pg_get_function_identity_arguments(p.oid),
         json_build_array(p.prokind, CASE WHEN p.prokind <> 'a' THEN pg_get_functiondef(p.oid) END)
    FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
   WHERE n.nspname = 'public'
  UNION ALL
  SELECT 'trigger', c.relname, t.tgname, json_build_array(t.tgenabled, pg_get_triggerdef(t.oid, false))
    FROM pg_trigger t JOIN pg_class c ON c.oid = t.tgrelid JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public' AND NOT t.tgisinternal
  UNION ALL
  SELECT 'event-trigger', evtname, '', json_build_array(evtevent, evtenabled, evtfoid::regprocedure::text, evttags)
    FROM pg_event_trigger
  UNION ALL
  SELECT 'policy', c.relname, p.polname,
         json_build_array(p.polcmd, p.polpermissive, pg_get_expr(p.polqual, p.polrelid, false),
           pg_get_expr(p.polwithcheck, p.polrelid, false), ARRAY(SELECT a::regrole::text FROM unnest(p.polroles) a ORDER BY a::regrole::text COLLATE "C"))
    FROM pg_policy p JOIN pg_class c ON c.oid = p.polrelid JOIN pg_namespace n ON n.oid = c.relnamespace
   WHERE n.nspname = 'public'
  UNION ALL
  SELECT 'schema', nspname, '', json_build_array()
    FROM pg_namespace WHERE nspname <> 'public' AND nspname <> 'information_schema' AND nspname NOT LIKE 'pg\_%'
)
SELECT coalesce(json_agg(json_build_array(kind, name, member, value)
  ORDER BY kind COLLATE "C", name COLLATE "C", member COLLATE "C")::text, '[]') FROM objects
