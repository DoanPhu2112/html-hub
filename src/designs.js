// Penpot-backed designs: the hub keeps the file list, versions (.penpot exports under uploads/) and
// membership; Penpot keeps the live working copy. Everything that talks to Penpot goes through the
// injected client (src/penpot-client.js); database and file helpers come from src/server.js.
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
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
 *   log?: (message: string) => void,
 * }} deps
 */
export function createDesignService({ db, penpot, teamId, uploadDir, fileType, safeJoin, newSlideId, sha256, getSlide, log = console.warn }) {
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

  return {
    archivePenpotFile,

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
