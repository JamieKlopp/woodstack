-- Read-only review candidates. These rows are not proof of an unintended grant.
-- Open the database with: sqlite3 -readonly /path/to/database.sqlite < docs/card-assignment-audit.sql
WITH events AS (
  SELECT board_id, card_id, type AS action, data, created_at
  FROM activity
  WHERE type IN ('card_member_added', 'board_member_added', 'board_member_role', 'board_member_removed')
  UNION
  SELECT board_id, card_id, action_type AS action, after_json AS data, created_at
  FROM audit_log
  WHERE board_id IS NOT NULL
    AND action_type IN ('card_member_added', 'board_member_added', 'board_member_role', 'board_member_removed')
),
safe_events AS (
  SELECT board_id, card_id, action, created_at,
         CASE WHEN json_valid(data) THEN data ELSE '{}' END AS data
  FROM events
),
candidates AS (
  SELECT
    b.workspace_id,
    b.id AS board_id,
    b.title AS board_title,
    b.visibility,
    m.id AS member_id,
    m.display_name,
    m.role AS workspace_role,
    bm.role AS board_role,
    bm.added_at,
    (SELECT COUNT(*) FROM safe_events e
      WHERE e.board_id = bm.board_id AND e.action = 'card_member_added'
        AND json_extract(e.data, '$.member.id') = bm.member_id
        AND COALESCE(json_extract(e.data, '$.imported'), 0) = 0
        AND ABS((julianday(e.created_at) - julianday(bm.added_at)) * 86400.0) <= 2.0
    ) AS matching_assignment_events,
    CASE WHEN b.import_job_id IS NOT NULL AND bm.added_at = b.created_at
              AND (b.created_by IS NULL OR bm.member_id <> b.created_by)
         THEN 1 ELSE 0 END AS from_import,
    CASE WHEN b.import_job_id IS NULL AND bm.added_at = b.created_at
              AND (b.created_by IS NULL OR bm.member_id <> b.created_by)
         THEN 1 ELSE 0 END AS from_board_copy_or_creation,
    (SELECT COUNT(*) FROM safe_events e
      WHERE e.board_id = bm.board_id
        AND e.action IN ('board_member_added', 'board_member_role')
        AND json_extract(e.data, '$.member.id') = bm.member_id
        AND e.created_at >= bm.added_at
    ) AS explicit_access_events
  FROM board_members bm
  JOIN boards b ON b.id = bm.board_id
  JOIN members m ON m.id = bm.member_id
)
SELECT *,
  CASE WHEN workspace_role IN ('viewer', 'observer') AND board_role IN ('member', 'admin')
       THEN 1 ELSE 0 END AS grants_readonly_user_edit_access
FROM candidates
WHERE matching_assignment_events > 0 OR from_import = 1 OR from_board_copy_or_creation = 1
ORDER BY grants_readonly_user_edit_access DESC, workspace_id, board_title, display_name;
