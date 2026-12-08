import { describe, expect, test } from "bun:test";
import { attachmentProblem, IMAGE_MAX_BYTES, MAX_ATTACHMENTS } from "../src/editor/ai-attachments.js";
import { bytesToBase64, imageIdsInChanges } from "../src/design/ai-bridge.js";

describe("attachmentProblem", () => {
  test("accepts PNG, JPEG, WebP and GIF up to the size limit", () => {
    for (const type of ["image/png", "image/jpeg", "image/webp", "image/gif"]) {
      expect(attachmentProblem({ type, size: IMAGE_MAX_BYTES }, 0)).toBe(null);
    }
  });
  test("refuses other types, big files and too many images", () => {
    expect(attachmentProblem({ type: "image/svg+xml", size: 10 }, 0)).toContain("PNG");
    expect(attachmentProblem({ type: "application/pdf", size: 10 }, 0)).toContain("PNG");
    expect(attachmentProblem({ type: "image/png", size: IMAGE_MAX_BYTES + 1 }, 0)).toContain("5 MB");
    expect(attachmentProblem({ type: "image/png", size: 10 }, MAX_ATTACHMENTS)).toContain(`${MAX_ATTACHMENTS}`);
  });
});

describe("bridge image helpers", () => {
  test("bytesToBase64 encodes like Buffer, also for large inputs", () => {
    const bytes = new Uint8Array(200_000).map((_, i) => (i * 31) % 256);
    expect(bytesToBase64(bytes)).toBe(Buffer.from(bytes).toString("base64"));
    expect(bytesToBase64(new Uint8Array([1, 2]))).toBe("AQI=");
  });
  test("imageIdsInChanges lists the pictures an answer places, once each", () => {
    expect(imageIdsInChanges({ add: [
      { type: "image", id: "a", imageId: "img_1" }, { type: "rect", id: "b" }, { type: "image", id: "c", imageId: "img_1" }, { type: "image", id: "d", imageId: "img_2" },
    ] })).toEqual(["img_1", "img_2"]);
    expect(imageIdsInChanges(null)).toEqual([]);
  });
});
