const RECENT_USE_MS = 6 * 60 * 60 * 1000;
const AVAILABLE = "(disabled_reason IS NULL OR disabled_until <= ?)";
const PDF_TABLE = `CREATE TABLE IF NOT EXISTS pdf_sources (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  file_id TEXT NOT NULL UNIQUE,
  file_unique_id TEXT UNIQUE,
  file_name TEXT,
  file_size INTEGER NOT NULL,
  upload_chat_id TEXT,
  message_id INTEGER NOT NULL,
  recent_questions TEXT NOT NULL,
  disabled_reason TEXT,
  disabled_until INTEGER,
  last_published_at INTEGER
)`;

export class PdfLibrary {
  constructor(sql) {
    this.sql = sql;
    sql.exec(PDF_TABLE);
    const columns = sql.exec("PRAGMA table_info(pdf_sources)").toArray();
    if (!columns.some((column) => column.name === "disabled_reason")) {
      // Keep existing IDs and prevent a merged file's ID from being assigned to a new PDF.
      sql.exec("ALTER TABLE pdf_sources RENAME TO previous_pdf_sources");
      sql.exec(PDF_TABLE);
      sql.exec(`INSERT INTO pdf_sources (
        id, file_id, file_unique_id, file_name, file_size, upload_chat_id, message_id, recent_questions
      ) SELECT id, file_id, file_unique_id, file_name, file_size, upload_chat_id, message_id, recent_questions
        FROM previous_pdf_sources`);
      sql.exec("DROP TABLE previous_pdf_sources");
    }
  }

  save(source, recentQuestions = []) {
    const uniqueId = source.fileUniqueId ?? null;
    const [existing, duplicate] = this.sql.exec(`
      SELECT id, upload_chat_id, message_id, disabled_reason, recent_questions, last_published_at FROM pdf_sources
      WHERE file_id = ? OR file_unique_id = ?
      ORDER BY file_unique_id = ? DESC`, source.fileId, uniqueId, uniqueId).toArray();
    if (!existing) {
      const { id } = this.sql.exec(`INSERT INTO pdf_sources (
        file_id, file_unique_id, file_name, file_size, upload_chat_id, message_id, recent_questions
      ) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING id`,
      source.fileId, uniqueId, source.fileName ?? null, source.fileSize ?? 0,
      source.chatId ?? null, source.messageId ?? 0, JSON.stringify(recentQuestions)).one();
      return { id, added: true };
    }

    if (!source.messageId) {
      this.sql.exec(`UPDATE pdf_sources SET file_name = COALESCE(file_name, ?),
        recent_questions = CASE WHEN recent_questions = '[]' THEN ? ELSE recent_questions END
        WHERE id = ?`, source.fileName ?? null, JSON.stringify(recentQuestions), existing.id);
      return;
    }
    if (source.chatId === existing.upload_chat_id && source.messageId <= existing.message_id) return;

    // Merge a legacy file-ID-only row if Telegram now identifies it as a known file.
    if (duplicate) {
      const byLastUse = [existing, duplicate].sort((a, b) => (b.last_published_at ?? 0) - (a.last_published_at ?? 0));
      const history = [...new Set(byLastUse.flatMap((row) => JSON.parse(row.recent_questions)))].slice(0, 6);
      this.sql.exec("UPDATE pdf_sources SET recent_questions = ?, last_published_at = ? WHERE id = ?",
        JSON.stringify(history), byLastUse[0].last_published_at, existing.id);
      this.sql.exec("DELETE FROM pdf_sources WHERE id = ?", duplicate.id);
    }
    const manuallyDisabled = existing.disabled_reason === "manual" || duplicate?.disabled_reason === "manual";
    this.sql.exec(`UPDATE pdf_sources SET file_id = ?, file_unique_id = COALESCE(?, file_unique_id),
      file_name = COALESCE(?, file_name), file_size = ?, upload_chat_id = ?, message_id = ?,
      disabled_reason = ?, disabled_until = NULL WHERE id = ?`,
    source.fileId, uniqueId, source.fileName ?? null, source.fileSize ?? 0,
    source.chatId ?? null, source.messageId, manuallyDisabled ? "manual" : null, existing.id);
    return { id: existing.id, added: false };
  }

  pick(skipped = [], now = Date.now()) {
    const [row] = this.sql.exec(`
      SELECT id, file_id, file_name, file_size, message_id, recent_questions FROM pdf_sources
      WHERE ${AVAILABLE} AND id NOT IN (SELECT value FROM json_each(?))
      ORDER BY COALESCE(last_published_at > ?, 0), random() LIMIT 1`,
    now, JSON.stringify(skipped), now - RECENT_USE_MS).toArray();
    return row && {
      id: row.id,
      fileId: row.file_id,
      fileName: row.file_name ?? undefined,
      fileSize: row.file_size,
      messageId: row.message_id,
      recentQuestions: JSON.parse(row.recent_questions),
    };
  }

  remember(source, question, at) {
    const [row] = this.sql.exec(`SELECT id, recent_questions FROM pdf_sources WHERE id = ? OR file_id = ?
      ORDER BY id = ? DESC LIMIT 1`, source.id, source.fileId, source.id).toArray();
    if (!row) return;
    const recent = JSON.parse(row.recent_questions).filter((item) => item !== question);
    this.sql.exec("UPDATE pdf_sources SET recent_questions = ?, last_published_at = ? WHERE id = ?",
      JSON.stringify([question, ...recent].slice(0, 6)), at, row.id);
  }

  available(id, now = Date.now()) {
    return this.sql.exec(`SELECT 1 FROM pdf_sources WHERE id = ? AND ${AVAILABLE}`, id, now).toArray().length > 0;
  }

  hasQuarantined(now = Date.now()) {
    return this.sql.exec(`SELECT 1 FROM pdf_sources WHERE disabled_reason <> 'manual'
      AND (disabled_until IS NULL OR disabled_until > ?) LIMIT 1`, now).toArray().length > 0;
  }

  quarantine(source, reason, until) {
    this.sql.exec(`UPDATE pdf_sources SET disabled_reason = ?, disabled_until = ?
      WHERE id = ? AND file_id = ? AND message_id = COALESCE(?, message_id)
      AND disabled_reason IS NOT 'manual'`, reason, until, source.id, source.fileId, source.messageId ?? null);
  }

  setDisabled(id, disabled) {
    const [row] = this.sql.exec(`UPDATE pdf_sources SET disabled_reason = ?, disabled_until = NULL
      WHERE id = ? RETURNING id, file_name`, disabled ? "manual" : null, id).toArray();
    return row;
  }

  list(after, limit) {
    return this.sql.exec(`SELECT id, file_name, disabled_reason, disabled_until FROM pdf_sources
      WHERE id > ? ORDER BY id LIMIT ?`, after, limit).toArray();
  }

  count() {
    return this.sql.exec("SELECT count(*) AS total FROM pdf_sources").one().total;
  }
}
