// Penpot-backed designs: the hub keeps the file list, versions (.penpot exports under uploads/) and
// membership; Penpot keeps the live working copy. Everything that talks to Penpot goes through the
// injected client (src/penpot-client.js); database and file helpers come from src/server.js.
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";

export const ARCHIVE_PROJECT_KEY = "__archive";
export const DESIGN_EXTENSION = ".penpot";

/**
 * @param {{
 *   db: import("bun:sqlite").Database,
 *   penpot: ReturnType<typeof import("./penpot-client.js").createPenpotClient>,
 *   teamId: string,
 *   uploadDir: string,
 *   fileType: string,
 *   safeJoin: (root: string, relative: string) => string | null,
 *   newSlideId: (title: string) => string,
 *   sha256: (content: Uint8Array) => string,
 *   getSlide: (id: string) => object,
 *   appendVersion: (slideId: string, options: object) => number,
 *   publicUri: string,
 *   leaveGraceMs?: number, autosaveMs?: number, tabTimeoutMs?: number, now?: () => number,
 *   log?: (message: string) => void,
 * }} deps
 */
export function createDesignService({
  db, penpot, teamId, publicUri, uploadDir, fileType, safeJoin, newSlideId, sha256, getSlide, appendVersion,
  leaveGraceMs = 30_000, autosaveMs = 60 * 60 * 1000, tabTimeoutMs = 30_000, now = Date.now, log = console.warn,
}) {
  // One save/restore at a time per design: exports are slow and two concurrent saves would both see
  // the same new revision.
  const locks = new Map();
  function withLock(slideId, work) {
    const previous = locks.get(slideId) || Promise.resolve();
    const run = previous.catch(() => {}).then(work);
    const tail = run.catch(() => {});
    locks.set(slideId, tail);
    tail.then(() => { if (locks.get(slideId) === tail) locks.delete(slideId); });
    return run;
  }

  const designRow = (slideId) => db.query(`
    SELECT s.id, s.title, s.category_id AS categoryId, c.name AS categoryName, s.penpot_file_id AS penpotFileId,
           s.penpot_revn AS penpotRevn, s.current_version AS currentVersion
    FROM slides s JOIN categories c ON c.id = s.category_id
    WHERE s.id = $id AND s.file_type = $fileType AND s.deleted_at IS NULL
  `).get({ $id: slideId, $fileType: fileType });

  /** Exports the Penpot file and appends it as a version, unless Penpot's revision is unchanged (or `force` is set for explicit checkpoints). */
  async function saveUnlocked(slideId, { author, description, eventType, force = false }) {
    const row = designRow(slideId);
    if (!row) return { code: "not_found" };
    const revn = await penpot.getRevision(row.penpotFileId);
    if (!force && revn === row.penpotRevn) return { code: "no_changes", currentVersion: row.currentVersion };
    const bytes = await penpot.exportFile(row.penpotFileId);
    const version = db.transaction(() => {
      const next = appendVersion(slideId, { content: bytes, author, description, eventType, extension: DESIGN_EXTENSION, penpotRevn: revn });
      db.query("UPDATE slides SET penpot_revn = $revn WHERE id = $id").run({ $id: slideId, $revn: revn });
      return next;
    })();
    return { version };
  }
  /** The Penpot project for a hub category (or the archive), created on first use. */
  async function projectFor(key, name) {
    const row = db.query("SELECT project_id AS projectId FROM penpot_projects WHERE category_id = $key").get({ $key: key });
    if (row) return row.projectId;
    const project = await penpot.createProject(teamId, name);
    db.query("INSERT OR IGNORE INTO penpot_projects (category_id, project_id) VALUES ($key, $projectId)").run({ $key: key, $projectId: project.id });
    return db.query("SELECT project_id AS projectId FROM penpot_projects WHERE category_id = $key").get({ $key: key }).projectId;
  }

  const archiveProject = () => projectFor(ARCHIVE_PROJECT_KEY, "Archive");

  /** Best effort: a Penpot file the hub no longer points at goes to the archive, never deleted. */
  async function archivePenpotFile(fileId) {
    try {
      await penpot.moveFile(fileId, await archiveProject());
    } catch (error) {
      log(`[designs] could not archive Penpot file ${fileId}: ${error.message}`);
    }
  }

  // Who has which design open (one process, like live drawings): slideId → room.
  // room = { tabs: Map<tabId, { userId, name, lastSeen }>, lastUserId, emptySince, lastAutosave, busy }
  const rooms = new Map();

  async function autosave(slideId, room, reason) {
    // A preview is unapplied AI work sitting in the file: saving now would capture it as a version.
    if (hasOpenPreview(slideId)) return "skipped";
    room.busy = true;
    try {
      const result = await saveUnlocked(slideId, { author: { id: room.lastUserId }, description: "Autosave", eventType: "autosave" });
      return result.code !== undefined && result.code !== "no_changes" ? "gone" : "saved";
    } catch (error) {
      log(`[designs] autosave failed for ${slideId} (${reason}): ${error.message}`);
      return "failed";
    } finally {
      room.busy = false;
    }
  }

  // Open AI previews (slideId → Map<messageId, { userId, groupId, tabId, openedAt, abandoned }>). In memory, like
  // presence: a restart forgets them (the plugin cleans leftover preview shapes). A preview belongs to the page tab
  // that built it; once that tab is gone (left, or no heartbeat for tabTimeoutMs) nobody can apply or discard it, so
  // it is "abandoned": no longer listed as open (the next plugin cleanup removes its group), but it still blocks
  // saves until a page clears it (clearAbandonedPreview) after its plugin confirmed the group is gone.
  const previewsBySlide = new Map();
  const hasOpenPreview = (slideId) => (previewsBySlide.get(slideId)?.size || 0) > 0;

  /** Marks the previews of `tabId` abandoned (its page left or timed out). */
  function abandonPreviewsOf(slideId, tabId) {
    for (const preview of previewsBySlide.get(slideId)?.values() || []) if (preview.tabId === tabId) preview.abandoned = true;
  }
  /** Whether the preview's tab is still around; a tab the room has not seen yet gets tabTimeoutMs from the opening. */
  function previewAlive(slideId, preview) {
    if (preview.abandoned) return false;
    const tab = rooms.get(slideId)?.tabs.get(preview.tabId);
    const lastSeen = tab ? tab.lastSeen : preview.openedAt;
    if (now() - lastSeen <= tabTimeoutMs) return true;
    preview.abandoned = true;
    return false;
  }

  /** The address a person signs in to Penpot with: the first email of their users.json entry. */
  const primaryEmail = (userId) => db.query("SELECT email FROM users WHERE id = $id AND active = 1").get({ $id: userId })?.email || null;

  return {
    archivePenpotFile,

    openPreview(slideId, { messageId, userId, groupId, tabId }) {
      if (!previewsBySlide.has(slideId)) previewsBySlide.set(slideId, new Map());
      previewsBySlide.get(slideId).set(messageId, { userId, groupId, tabId, openedAt: now(), abandoned: false });
    },
    closePreview(slideId, messageId) {
      const open = previewsBySlide.get(slideId);
      if (!open) return;
      open.delete(messageId);
      if (open.size === 0) previewsBySlide.delete(slideId);
    },
    /** Every registered preview of the design, with `abandoned` up to date. */
    openPreviews(slideId) {
      return [...(previewsBySlide.get(slideId) || [])].map(([messageId, info]) => {
        previewAlive(slideId, info);
        return { messageId, ...info };
      });
    },
    /**
     * Closes an abandoned preview (its group is gone from the file). → "cleared" | "live" (its tab is still
     * open: only that page decides) | "not_found".
     */
    clearAbandonedPreview(slideId, messageId) {
      const preview = previewsBySlide.get(slideId)?.get(messageId);
      if (!preview) return "not_found";
      if (previewAlive(slideId, preview)) return "live";
      this.closePreview(slideId, messageId);
      return "cleared";
    },

    /** Moves the design's Penpot file to the Archive project; throws if Penpot refuses (nothing is deleted then). */
    async archive(slideId) {
      const row = designRow(slideId);
      if (!row) return;
      await penpot.moveFile(row.penpotFileId, await archiveProject());
    },

    /** Adds the user's primary email to the team as editor if missing. → { member: boolean } */
    async ensureMember(user) {
      const email = primaryEmail(user.id);
      if (!email) return { member: false };
      const members = await penpot.listMembers(teamId);
      if (members.some((member) => member.email === email)) return { member: true };
      const { added } = await penpot.addMember(teamId, email, "editor");
      return { member: added };
    },

    /** Removes team members whose email is no longer anyone's primary email; owners and admins stay. */
    async syncMembers() {
      const allowed = new Set(db.query("SELECT email FROM users WHERE active = 1 AND email IS NOT NULL").all().map((row) => row.email.toLowerCase()));
      const removed = [];
      for (const member of await penpot.listMembers(teamId)) {
        if (member.role === "owner" || member.role === "admin" || allowed.has(member.email)) continue;
        await penpot.removeMember(teamId, member.profileId);
        removed.push(member.email);
      }
      return { removed };
    },

    /**
     * A design page is open in tab `tabId` (sent every few seconds; `leaving` on close).
     * → { penpotFileId, others: string[] } | null when the design does not exist.
     */
    heartbeat(slideId, user, tabId, { leaving = false } = {}) {
      const row = designRow(slideId);
      if (!row) return null;
      let room = rooms.get(slideId);
      if (!room) {
        room = { tabs: new Map(), lastUserId: user.id, emptySince: null, lastAutosave: now(), busy: false };
        rooms.set(slideId, room);
      }
      room.lastUserId = user.id;
      if (leaving) {
        room.tabs.delete(tabId);
        abandonPreviewsOf(slideId, tabId);
        if (room.tabs.size === 0) room.emptySince = now();
      } else {
        // A tab that comes back (e.g. a laptop waking up) still has its preview on screen.
        for (const preview of previewsBySlide.get(slideId)?.values() || []) if (preview.tabId === tabId) preview.abandoned = false;
        room.tabs.set(tabId, { userId: user.id, name: user.name, lastSeen: now() });
        room.emptySince = null;
      }
      const others = [...new Set([...room.tabs.values()].filter((tab) => tab.userId !== user.id).map((tab) => tab.name))].sort();
      return { penpotFileId: row.penpotFileId, others };
    },

    /** Runs due autosaves: after the last person left (grace period) and periodically while open. */
    async tick() {
      const time = now();
      for (const [slideId, room] of rooms) {
        if (room.busy) continue;
        for (const [tabId, tab] of room.tabs) {
          if (time - tab.lastSeen > tabTimeoutMs) {
            room.tabs.delete(tabId);
            abandonPreviewsOf(slideId, tabId);
            if (room.tabs.size === 0) room.emptySince = tab.lastSeen + tabTimeoutMs;
          }
        }
        if (room.tabs.size === 0) {
          if (room.emptySince === null || time - room.emptySince < leaveGraceMs) continue;
          const outcome = await withLock(slideId, () => autosave(slideId, room, "last person left"));
          // Keep the room on failure so the next tick retries; drop it once saved (unless someone came back). A skipped autosave (open AI preview) retries too.
          if (outcome === "saved" || outcome === "gone") { if (room.tabs.size === 0) rooms.delete(slideId); }
        } else if (time - room.lastAutosave >= autosaveMs) {
          const outcome = await withLock(slideId, () => autosave(slideId, room, "periodic"));
          if (outcome === "saved" || outcome === "gone") room.lastAutosave = time;
          if (outcome === "gone") rooms.delete(slideId);
        }
      }
    },

    /** What the design page needs to show the workspace. → { workspaceUrl, penpotFileId, member } | null */
    async openSession(slideId, user) {
      const row = designRow(slideId);
      if (!row) return null;
      const { member } = await this.ensureMember(user);
      return {
        workspaceUrl: `${publicUri}/?screen=workspace&team-id=${encodeURIComponent(teamId)}&file-id=${encodeURIComponent(row.penpotFileId)}&wasm=true`,
        penpotFileId: row.penpotFileId,
        member,
      };
    },

    /** → { version } | { code: "no_changes", currentVersion } | { code: "preview_open" } | { code: "not_found" } */
    saveVersion(slideId, { author, description, eventType = "version_saved", force = false }) {
      return withLock(slideId, () => hasOpenPreview(slideId) ? { code: "preview_open" } : saveUnlocked(slideId, { author, description, eventType, force }));
    },

    /**
     * Imports version `version` as a new Penpot file and points the design at it; the old file is
     * archived. Unsaved Penpot edits are saved as a version first, so restoring never loses work.
     * → { version, penpotFileId } | { code: "preview_open" } | { code: "not_found" }
     */
    restoreVersion(slideId, version, { author, description }) {
      return withLock(slideId, async () => {
        // Restoring first saves the file as it is: with a preview open that would store the preview shapes.
        if (hasOpenPreview(slideId)) return { code: "preview_open" };
        const source = db.query("SELECT file_path AS filePath FROM slide_versions WHERE slide_id = $id AND version = $version")
          .get({ $id: slideId, $version: version });
        const sourcePath = source && safeJoin(uploadDir, source.filePath);
        if (!designRow(slideId) || !sourcePath || !existsSync(sourcePath)) return { code: "not_found" };
        await saveUnlocked(slideId, { author, description: `Unsaved edits (kept before restoring v${version})`, eventType: "version_saved" });

        const row = designRow(slideId);
        const bytes = new Uint8Array(readFileSync(sourcePath));
        const projectId = await projectFor(row.categoryId, row.categoryName);
        const imported = await penpot.importFile(projectId, row.title, bytes);
        let revn;
        try {
          revn = await penpot.getRevision(imported.id);
        } catch (error) {
          await archivePenpotFile(imported.id);
          throw error;
        }
        const created = db.transaction(() => {
          const next = appendVersion(slideId, { content: bytes, author, description, eventType: "version_restored", extension: DESIGN_EXTENSION, penpotRevn: revn });
          db.query("UPDATE slides SET penpot_file_id = $fileId, penpot_revn = $revn WHERE id = $id").run({ $id: slideId, $fileId: imported.id, $revn: revn });
          return next;
        })();
        await archivePenpotFile(row.penpotFileId);
        return { version: created, penpotFileId: imported.id };
      });
    },

    /**
     * Creates the Penpot file, exports it as v1 and stores the slide. Penpot calls come first; the
     * hub's rows and files are only written once every Penpot call succeeded.
     */
    async createDesign({ title, categoryId, categoryName, owner, author, tags = [] }) {
      const projectId = await projectFor(categoryId, categoryName);
      const file = await penpot.createFile(projectId, title);
      let bytes;
      let revn;
      try {
        revn = await penpot.getRevision(file.id);
        bytes = await penpot.exportFile(file.id);
      } catch (error) {
        await archivePenpotFile(file.id);
        throw error;
      }

      const slideId = newSlideId(title);
      const relativeDir = path.posix.join(categoryId, slideId);
      const absoluteDir = safeJoin(uploadDir, relativeDir);
      if (!absoluteDir) throw new Error(`refusing to write outside uploads: ${relativeDir}`);
      const fileName = `v1${DESIGN_EXTENSION}`;
      const relativePath = path.posix.join(relativeDir, fileName);
      try {
        mkdirSync(absoluteDir, { recursive: true });
        writeFileSync(path.join(absoluteDir, fileName), bytes);
        db.transaction(() => {
          db.query(`
            INSERT INTO slides (id, title, category_id, owner_user_id, original_name, file_name, file_path, file_type, file_size, tags,
                                current_version, penpot_file_id, penpot_revn)
            VALUES ($id, $title, $categoryId, $ownerId, $originalName, $fileName, $filePath, $fileType, $size, $tags, 1, $penpotFileId, $revn)
          `).run({
            $id: slideId, $title: title, $categoryId: categoryId, $ownerId: owner.id, $originalName: `${title}${DESIGN_EXTENSION}`,
            $fileName: fileName, $filePath: relativePath, $fileType: fileType, $size: bytes.byteLength, $tags: JSON.stringify(tags),
            $penpotFileId: file.id, $revn: revn,
          });
          db.query(`
            INSERT INTO slide_versions (slide_id, version, file_path, file_size, sha256, author_user_id, description, penpot_revn)
            VALUES ($slideId, 1, $filePath, $size, $sha, $author, 'Created', $revn)
          `).run({ $slideId: slideId, $filePath: relativePath, $size: bytes.byteLength, $sha: sha256(bytes), $author: author.id, $revn: revn });
          db.query("INSERT INTO upload_events (slide_id, user_id, event_type) VALUES ($slideId, $userId, 'created')")
            .run({ $slideId: slideId, $userId: author.id });
        })();
      } catch (error) {
        rmSync(absoluteDir, { recursive: true, force: true });
        await archivePenpotFile(file.id);
        throw error;
      }
      return getSlide(slideId);
    },

    /**
     * Imports a converted (or uploaded) `.penpot` archive into Penpot, stores v1.penpot (and optional
     * `source.fig` original file), and records the slide with its import metadata & ConversionReport.
     */
    async importDesign({
      title, categoryId, categoryName, owner, author, tags = [],
      penpotBytes, sourceFigBytes = null, importSource = "figma", importReport = null,
    }) {
      const projectId = await projectFor(categoryId, categoryName);
      const imported = await penpot.importFile(projectId, title, penpotBytes);
      let revn;
      let storedBytes = penpotBytes;
      try {
        revn = await penpot.getRevision(imported.id);
      } catch (error) {
        await archivePenpotFile(imported.id);
        throw error;
      }

      const slideId = newSlideId(title);
      const relativeDir = path.posix.join(categoryId, slideId);
      const absoluteDir = safeJoin(uploadDir, relativeDir);
      if (!absoluteDir) {
        await archivePenpotFile(imported.id);
        throw new Error(`refusing to write outside uploads: ${relativeDir}`);
      }
      const fileName = `v1${DESIGN_EXTENSION}`;
      const relativePath = path.posix.join(relativeDir, fileName);
      const reportJson = importReport ? JSON.stringify(importReport).slice(0, 512 * 1024) : null;
      const versionDesc = importSource === "figma" ? "Imported from Figma" : "Imported from Penpot";
      try {
        mkdirSync(absoluteDir, { recursive: true });
        writeFileSync(path.join(absoluteDir, fileName), storedBytes);
        if (sourceFigBytes && sourceFigBytes.length) {
          writeFileSync(path.join(absoluteDir, "source.fig"), sourceFigBytes);
        }
        db.transaction(() => {
          db.query(`
            INSERT INTO slides (id, title, category_id, owner_user_id, original_name, file_name, file_path, file_type, file_size, tags,
                                current_version, penpot_file_id, penpot_revn, import_source, import_report)
            VALUES ($id, $title, $categoryId, $ownerId, $originalName, $fileName, $filePath, $fileType, $size, $tags,
                    1, $penpotFileId, $revn, $importSource, $importReport)
          `).run({
            $id: slideId, $title: title, $categoryId: categoryId, $ownerId: owner.id, $originalName: `${title}${DESIGN_EXTENSION}`,
            $fileName: fileName, $filePath: relativePath, $fileType: fileType, $size: storedBytes.byteLength, $tags: JSON.stringify(tags),
            $penpotFileId: imported.id, $revn: revn, $importSource: importSource, $importReport: reportJson,
          });
          db.query(`
            INSERT INTO slide_versions (slide_id, version, file_path, file_size, sha256, author_user_id, description, penpot_revn)
            VALUES ($slideId, 1, $filePath, $size, $sha, $author, $desc, $revn)
          `).run({
            $slideId: slideId, $filePath: relativePath, $size: storedBytes.byteLength,
            $sha: sha256(storedBytes), $author: author.id, $desc: versionDesc, $revn: revn,
          });
          db.query("INSERT INTO upload_events (slide_id, user_id, event_type) VALUES ($slideId, $userId, 'imported')")
            .run({ $slideId: slideId, $userId: author.id });
        })();
      } catch (error) {
        rmSync(absoluteDir, { recursive: true, force: true });
        await archivePenpotFile(imported.id);
        throw error;
      }
      return getSlide(slideId);
    },
  };
}
