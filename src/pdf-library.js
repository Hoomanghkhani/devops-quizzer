export class PdfLibrary {
  constructor(sql) {
    this.sql = sql;
    sql.exec(`CREATE TABLE IF NOT EXISTS pdf_sources (
      id INTEGER PRIMARY KEY,
      file_id TEXT NOT NULL UNIQUE,
      file_unique_id TEXT UNIQUE,
      file_name TEXT,
      file_size INTEGER NOT NULL,
      upload_chat_id TEXT,
      message_id INTEGER NOT NULL,
      recent_questions TEXT NOT NULL
    )`);
  }

  save(source, recentQuestions = []) {
    const uniqueId = source.fileUniqueId ?? null;
    const [existing, duplicate] = this.sql.exec(`
      SELECT id, upload_chat_id, message_id FROM pdf_sources
      WHERE file_id = ? OR file_unique_id = ?
      ORDER BY file_unique_id = ? DESC`, source.fileId, uniqueId, uniqueId).toArray();
    if (!existing) {
      this.sql.exec(`INSERT INTO pdf_sources (
        file_id, file_unique_id, file_name, file_size, upload_chat_id, message_id, recent_questions
      ) VALUES (?, ?, ?, ?, ?, ?, ?)`,
      source.fileId, uniqueId, source.fileName ?? null, source.fileSize ?? 0,
      source.chatId ?? null, source.messageId ?? 0, JSON.stringify(recentQuestions));
      return true;
    }

    if (!source.messageId) {
      this.sql.exec(`UPDATE pdf_sources SET file_name = COALESCE(file_name, ?),
        recent_questions = CASE WHEN recent_questions = '[]' THEN ? ELSE recent_questions END
        WHERE id = ?`, source.fileName ?? null, JSON.stringify(recentQuestions), existing.id);
      return false;
    }
    if (source.chatId === existing.upload_chat_id && source.messageId <= existing.message_id) return false;

    // Merge a legacy file-ID-only row if Telegram now identifies it as a known file.
    if (duplicate) this.sql.exec("DELETE FROM pdf_sources WHERE id = ?", duplicate.id);
    this.sql.exec(`UPDATE pdf_sources SET file_id = ?, file_unique_id = COALESCE(?, file_unique_id),
      file_name = COALESCE(?, file_name), file_size = ?, upload_chat_id = ?, message_id = ? WHERE id = ?`,
    source.fileId, uniqueId, source.fileName ?? null, source.fileSize ?? 0,
    source.chatId ?? null, source.messageId, existing.id);
    return false;
  }

  pick(skipped = []) {
    const [row] = this.sql.exec(`
      SELECT id, file_id, file_name, file_size, recent_questions FROM pdf_sources
      WHERE id NOT IN (SELECT value FROM json_each(?))
      ORDER BY random() LIMIT 1`, JSON.stringify(skipped)).toArray();
    return row && {
      id: row.id,
      fileId: row.file_id,
      fileName: row.file_name ?? undefined,
      fileSize: row.file_size,
      recentQuestions: JSON.parse(row.recent_questions),
    };
  }

  remember(source, question) {
    const recent = source.recentQuestions.filter((item) => item !== question);
    this.sql.exec("UPDATE pdf_sources SET recent_questions = ? WHERE id = ?", JSON.stringify([question, ...recent].slice(0, 6)), source.id);
  }

  count() {
    return this.sql.exec("SELECT count(*) AS total FROM pdf_sources").one().total;
  }
}
