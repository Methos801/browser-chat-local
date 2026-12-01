import type { Database } from "sql.js";

export function defaultBranchId(sessionId: string): string {
  return "default:" + sessionId;
}

// Imported message identity is injective, even for session IDs containing separators.
const legacyId = "'legacy:' || hex(CAST(m.conversation_id AS BLOB)) || ':' || m.position";

/** Caller owns the staging transaction. Never decode and re-encode v1 message JSON. */
export function initializeBranches(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_messages (
      id TEXT PRIMARY KEY NOT NULL, session_id TEXT NOT NULL REFERENCES conversations(id),
      role TEXT NOT NULL, json TEXT NOT NULL, legacy_position INTEGER,
      UNIQUE(session_id,id), UNIQUE(session_id,legacy_position)
    );
    CREATE TABLE IF NOT EXISTS branch_heads (
      id TEXT PRIMARY KEY NOT NULL, session_id TEXT NOT NULL REFERENCES conversations(id),
      parent_id TEXT, fork_message_id TEXT, revision INTEGER NOT NULL CHECK(revision >= 0),
      created_at TEXT NOT NULL, UNIQUE(session_id,id),
      CHECK((parent_id IS NULL) = (fork_message_id IS NULL)),
      FOREIGN KEY(session_id,parent_id) REFERENCES branch_heads(session_id,id),
      FOREIGN KEY(session_id,fork_message_id) REFERENCES session_messages(session_id,id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS branch_session_root ON branch_heads(session_id) WHERE parent_id IS NULL;
    CREATE TABLE IF NOT EXISTS branch_messages (
      session_id TEXT NOT NULL, branch_id TEXT NOT NULL,
      position INTEGER NOT NULL CHECK(position >= 0), message_id TEXT NOT NULL,
      PRIMARY KEY(branch_id,position), UNIQUE(branch_id,message_id),
      FOREIGN KEY(session_id,branch_id) REFERENCES branch_heads(session_id,id),
      FOREIGN KEY(session_id,message_id) REFERENCES session_messages(session_id,id)
    );
    CREATE INDEX IF NOT EXISTS branch_message_owner ON branch_messages(session_id,message_id);
    CREATE TABLE IF NOT EXISTS branch_tasks (
      id TEXT PRIMARY KEY NOT NULL, session_id TEXT NOT NULL, branch_id TEXT NOT NULL,
      controller_id TEXT NOT NULL, revision INTEGER NOT NULL CHECK(revision >= 0), status TEXT NOT NULL,
      UNIQUE(session_id,branch_id,id),
      FOREIGN KEY(session_id,branch_id) REFERENCES branch_heads(session_id,id)
    );
    CREATE TABLE IF NOT EXISTS branch_runs (
      id TEXT PRIMARY KEY NOT NULL, session_id TEXT NOT NULL, branch_id TEXT NOT NULL,
      source_branch_id TEXT NOT NULL, task_id TEXT, client_send_id TEXT NOT NULL, request_hash TEXT NOT NULL,
      user_message_id TEXT NOT NULL, expected_revision INTEGER NOT NULL CHECK(expected_revision >= 0),
      accepted_revision INTEGER NOT NULL CHECK(accepted_revision > 0),
      owned_revision INTEGER NOT NULL CHECK(owned_revision >= accepted_revision),
      status TEXT NOT NULL CHECK(status IN ('running','completed','failed','cancelled','interrupted')),
      started_at TEXT NOT NULL, ended_at TEXT, CHECK((status='running') = (ended_at IS NULL)),
      UNIQUE(session_id,client_send_id),
      FOREIGN KEY(session_id,branch_id) REFERENCES branch_heads(session_id,id),
      FOREIGN KEY(session_id,source_branch_id) REFERENCES branch_heads(session_id,id),
      FOREIGN KEY(session_id,user_message_id) REFERENCES session_messages(session_id,id),
      FOREIGN KEY(session_id,branch_id,task_id) REFERENCES branch_tasks(session_id,branch_id,id)
    );
    CREATE UNIQUE INDEX IF NOT EXISTS branch_active_run ON branch_runs(branch_id) WHERE status='running';
    CREATE TRIGGER IF NOT EXISTS branch_message_content_is_immutable BEFORE UPDATE ON session_messages
      BEGIN SELECT RAISE(ABORT,'Accepted message content is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS branch_message_reference_is_immutable BEFORE UPDATE ON branch_messages
      BEGIN SELECT RAISE(ABORT,'Accepted branch references are immutable'); END;
    CREATE TRIGGER IF NOT EXISTS branch_lineage_is_immutable BEFORE UPDATE OF id,session_id,parent_id,fork_message_id,created_at ON branch_heads
      BEGIN SELECT RAISE(ABORT,'Accepted branch lineage is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS branch_revision_only_advances BEFORE UPDATE OF revision ON branch_heads WHEN NEW.revision!=OLD.revision+1
      BEGIN SELECT RAISE(ABORT,'Branch revisions must advance by one'); END;
    CREATE VIEW IF NOT EXISTS branch_transcript AS
      SELECT b.session_id,b.branch_id,b.position,b.message_id,m.role,m.json
      FROM branch_messages b JOIN session_messages m ON m.session_id=b.session_id AND m.id=b.message_id;

    INSERT INTO branch_heads(id,session_id,revision,created_at)
      SELECT 'default:' || c.id,c.id,(SELECT COUNT(*) FROM messages m WHERE m.conversation_id=c.id),c.created_at
      FROM conversations c WHERE NOT EXISTS (SELECT 1 FROM branch_heads b WHERE b.session_id=c.id AND b.parent_id IS NULL);
    INSERT INTO session_messages(id,session_id,role,json,legacy_position)
      SELECT ${legacyId},m.conversation_id,m.role,m.json,m.position FROM messages m
      WHERE NOT EXISTS (SELECT 1 FROM session_messages s WHERE s.session_id=m.conversation_id AND s.legacy_position=m.position);
    WITH imported AS (
      SELECT m.conversation_id,ROW_NUMBER() OVER (PARTITION BY m.conversation_id ORDER BY m.position)-1 AS ordinal,${legacyId} AS message_id
      FROM messages m
    )
    INSERT INTO branch_messages(session_id,branch_id,position,message_id)
      SELECT i.conversation_id,'default:' || i.conversation_id,i.ordinal,i.message_id FROM imported i
      WHERE NOT EXISTS (SELECT 1 FROM branch_messages b WHERE b.branch_id='default:' || i.conversation_id AND b.message_id=i.message_id);
  `);
}

/** Validate both the imported bytes and subsequent branch/run relationships on an opened database. */
export function validateBranches(db: Database): void {
  const invalid = (reason: string, query: string) => {
    if (db.exec(query)[0]?.values.length) throw Error("Invalid conversation branches: " + reason);
  };
  const expected: Record<string, string[]> = {
    table: ["branch_heads", "branch_messages", "session_messages", "branch_tasks", "branch_runs"],
    view: ["branch_transcript"],
    index: ["branch_session_root", "branch_active_run"],
    trigger: ["branch_message_content_is_immutable", "branch_message_reference_is_immutable", "branch_lineage_is_immutable", "branch_revision_only_advances"],
  };
  for (const [type, names] of Object.entries(expected)) {
    const existing = new Set(db.exec("SELECT name FROM sqlite_master WHERE type=?", [type])[0]?.values.map(row => row[0]));
    if (names.some(name => !existing.has(name))) throw Error("Missing conversation branch schema " + type);
  }
  invalid("broken ownership reference", "PRAGMA foreign_key_check");
  invalid("missing default branch", `SELECT 1 FROM conversations c LEFT JOIN branch_heads b
    ON b.id='default:' || c.id AND b.session_id=c.id AND b.parent_id IS NULL WHERE b.id IS NULL LIMIT 1`);
  invalid("changed legacy message identity or bytes", `SELECT 1 FROM messages m LEFT JOIN session_messages s
    ON s.session_id=m.conversation_id AND s.legacy_position=m.position
    WHERE s.id IS NULL OR s.id != (${legacyId}) OR s.json != m.json OR s.role != m.role LIMIT 1`);
  invalid("malformed message JSON or role disagreement", `SELECT 1 FROM session_messages
    WHERE CASE WHEN NOT json_valid(json) THEN 1 WHEN json_type(json)!='object' THEN 1
      ELSE json_extract(json,'$.role') IS NOT role END LIMIT 1`);
  invalid("missing original legacy record", `SELECT 1 FROM session_messages s LEFT JOIN messages m
    ON m.conversation_id=s.session_id AND m.position=s.legacy_position WHERE s.legacy_position IS NOT NULL AND m.position IS NULL LIMIT 1`);
  invalid("changed legacy order", `WITH originals AS (
      SELECT m.conversation_id AS session_id, ${legacyId} AS message_id,
      ROW_NUMBER() OVER(PARTITION BY m.conversation_id ORDER BY m.position)-1 AS ordinal FROM messages m)
    SELECT 1 FROM originals o LEFT JOIN branch_messages b
    ON b.branch_id='default:' || o.session_id AND b.position=o.ordinal AND b.message_id=o.message_id WHERE b.message_id IS NULL LIMIT 1`);
  invalid("unreachable message", `SELECT 1 FROM session_messages m WHERE NOT EXISTS
    (SELECT 1 FROM branch_messages b WHERE b.session_id=m.session_id AND b.message_id=m.id) LIMIT 1`);
  invalid("invalid head revision or gap in message positions", `SELECT 1 FROM branch_heads h LEFT JOIN branch_messages b ON b.branch_id=h.id
    GROUP BY h.id HAVING typeof(h.revision)!='integer' OR h.revision<COUNT(b.message_id) OR COALESCE(MAX(b.position),-1)+1 != COUNT(b.message_id) LIMIT 1`);
  invalid("unreachable parent or cyclic lineage", `WITH RECURSIVE connected(id) AS (
    SELECT id FROM branch_heads WHERE parent_id IS NULL UNION SELECT c.id FROM branch_heads c JOIN connected p ON p.id=c.parent_id)
    SELECT 1 FROM branch_heads WHERE id NOT IN (SELECT id FROM connected) LIMIT 1`);
  const hasExplicitForks=!!db.exec("SELECT 1 FROM sqlite_master WHERE name='chat_explicit_forks' AND type='table'")[0];
  if (hasExplicitForks) invalid("invalid explicit Chat fork receipt", `SELECT 1 FROM chat_explicit_forks f JOIN branch_heads h ON h.id=f.branch_id
    WHERE h.parent_id IS NULL OR h.session_id!=f.session_id OR length(f.request_hash)!=64 OR f.request_hash GLOB '*[^a-f0-9]*'
      OR EXISTS(SELECT 1 FROM branch_tasks w WHERE w.session_id=f.session_id AND w.controller_id='work:v1') LIMIT 1`);
  const explicit=hasExplicitForks?"EXISTS(SELECT 1 FROM chat_explicit_forks f WHERE f.session_id=h.session_id AND f.branch_id=h.id)":"0";
  invalid("invalid branch fork point", `SELECT 1 FROM branch_heads h LEFT JOIN branch_transcript p
    ON p.branch_id=h.parent_id AND p.message_id=h.fork_message_id
    LEFT JOIN branch_transcript c ON c.branch_id=h.id AND c.position=p.position
    WHERE h.parent_id IS NOT NULL AND (p.message_id IS NULL OR c.message_id IS NULL OR CASE WHEN ${explicit}
      THEN p.role!='assistant' OR COALESCE(json_array_length(p.json,'$.toolCalls'),0)!=0 OR c.message_id!=p.message_id
      ELSE p.role!='user' OR c.role!='user' OR c.message_id=p.message_id END) LIMIT 1`);
  invalid("fork lost its shared prefix", `SELECT 1 FROM branch_heads h
    JOIN branch_messages fork ON fork.branch_id=h.parent_id AND fork.message_id=h.fork_message_id
    JOIN branch_messages p ON p.branch_id=h.parent_id AND p.position<fork.position
    LEFT JOIN branch_messages c ON c.branch_id=h.id AND c.position=p.position
    WHERE c.message_id IS NULL OR c.message_id!=p.message_id LIMIT 1`);
  invalid("invalid run ownership or fence", `SELECT 1 FROM branch_runs r
    JOIN branch_heads h ON h.id=r.branch_id LEFT JOIN branch_transcript t ON t.branch_id=h.id AND t.message_id=r.user_message_id
    WHERE t.message_id IS NULL OR t.role!='user' OR r.owned_revision>h.revision
      OR (r.status='running' AND r.owned_revision!=h.revision)
      OR (r.source_branch_id!=r.branch_id AND (h.parent_id IS NULL OR h.parent_id!=r.source_branch_id)) LIMIT 1`);
}

/** A fresh sole writer cannot inherit the right to complete another process's model call. */
export function recoverBranchRuns(db: Database): number {
  db.run("UPDATE branch_runs SET status='interrupted',ended_at=? WHERE status='running'", [new Date().toISOString()]);
  return db.getRowsModified();
}
