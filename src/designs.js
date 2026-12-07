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
 *   log?: (message: string) => void,
 * }} deps
 */
export function createDesignService({ db, penpot, teamId, publicUri, uploadDir, fileType, safeJoin, newSlideId, sha256, getSlide, appendVersion, log = console.warn }) {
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

  /** Exports the Penpot file and appends it as a version, unless Penpot's revision is unchanged. */
  async function saveUnlocked(slideId, { author, description, eventType }) {
    const row = designRow(slideId);
    if (!row) return { code: "not_found" };
    const revn = await penpot.getRevision(row.penpotFileId);
    if (revn === row.penpotRevn) return { code: "no_changes", currentVersion: row.currentVersion };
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

  /** The address a person signs in to Penpot with: the first email of their users.json entry. */
  const primaryEmail = (userId) => db.query("SELECT email FROM users WHERE id = $id AND active = 1").get({ $id: userId })?.email || null;

  return {
    archivePenpotFile,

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

    /** What the design page needs to show the workspace. → { workspaceUrl, penpotFileId, member } | null */
    async openSession(slideId, user) {
      const row = designRow(slideId);
      if (!row) return null;
      const { member } = await this.ensureMember(user);
      return {
        workspaceUrl: `${publicUri}/#/workspace?team-id=${encodeURIComponent(teamId)}&file-id=${encodeURIComponent(row.penpotFileId)}`,
        penpotFileId: row.penpotFileId,
        member,
      };
    },

    /** → { version } | { code: "no_changes", currentVersion } | { code: "not_found" } */
    saveVersion(slideId, { author, description, eventType = "version_saved" }) {
      return withLock(slideId, () => saveUnlocked(slideId, { author, description, eventType }));
    },

    /**
     * Imports version `version` as a new Penpot file and points the design at it; the old file is
     * archived. Unsaved Penpot edits are saved as a version first, so restoring never loses work.
     * → { version, penpotFileId } | { code: "not_found" }
     */
    restoreVersion(slideId, version, { author, description }) {
      return withLock(slideId, async () => {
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
  };
}
