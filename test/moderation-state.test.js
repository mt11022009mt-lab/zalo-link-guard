import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_RENDER_URL,
  ModerationState,
  getPublicBaseUrl,
} from "../src/moderation-state.js";

test("a temporary database write failure does not poison later counter saves", async () => {
  let attempts = 0;
  let persisted;
  const state = new ModerationState("unused.json", {
    initialData: { version: 1, incidents: [], cases: [], manualKicks: [] },
    saveHook: async (snapshot) => {
      if (++attempts === 1) throw new Error("temporary database outage");
      persisted = structuredClone(snapshot);
    },
  });
  const violation = (messageId) => ({
    groupId: "group-1", userId: "member-1", messageId,
    links: [{ url: "https://spam.example/a" }],
  });
  assert.equal(state.recordViolation(violation("1")).count, 1);
  await assert.rejects(state.flush(), /temporary database outage/);
  assert.equal(state.recordViolation(violation("2")).count, 2);
  await state.flush();
  assert.equal(persisted.incidents.length, 2);
});

test("activeGroups and disabledGroups management in ModerationState", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mod-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = new ModerationState(join(dir, "state.json"), {
    initialData: { version: 1, incidents: [], cases: [], manualKicks: [] },
  });

  assert.equal(state.isGroupActive("g1", ["cfg-group"]), false);
  assert.equal(state.isGroupActive("cfg-group", ["cfg-group"]), true);

  state.activateGroup("g1");
  assert.equal(state.isGroupActive("g1", ["cfg-group"]), true);

  state.disableGroup("g1");
  assert.equal(state.isGroupActive("g1", ["cfg-group"]), false);

  state.enableGroup("g1");
  assert.equal(state.isGroupActive("g1", ["cfg-group"]), true);

  state.deactivateGroup("g1");
  assert.equal(state.isGroupActive("g1", ["cfg-group"]), false);
});

test("getPublicBaseUrl and legacy URL migration in ModerationState", (t) => {
  assert.equal(DEFAULT_RENDER_URL, "https://zalo-link-guard-netf.onrender.com");
  assert.equal(getPublicBaseUrl({}), DEFAULT_RENDER_URL);
  assert.equal(
    getPublicBaseUrl({ RENDER_EXTERNAL_URL: "https://custom.onrender.com///" }),
    "https://custom.onrender.com",
  );

  const dir = mkdtempSync(join(tmpdir(), "mod-migrate-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = new ModerationState(join(dir, "state.json"), {
    initialData: {
      version: 1,
      incidents: [],
      cases: [],
      manualKicks: [],
      locketVideoUrl: "https://zalo-link-guard-1.onrender.com/download/video",
      locketOrders: [{ uid: "legacy" }],
      mutedMembers: [{ userId: "legacy" }],
    },
  });

  assert.equal(state.getVideoUrl(), `${DEFAULT_RENDER_URL}/download/video`);
  assert.equal(state.data.locketVideoUrl, `${DEFAULT_RENDER_URL}/download/video`);

  state.data.locketVideoUrl = "https://zalo-link-guard-1.onrender.com/download/video";
  assert.equal(state.getVideoUrl(), `${DEFAULT_RENDER_URL}/download/video`);
});

test("Video Memory management and getVideoPath priority in ModerationState", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "mod-video-"));
  const stateDir = mkdtempSync(join(tmpdir(), "mod-state-dir-"));
  const assetsDir = mkdtempSync(join(tmpdir(), "mod-assets-dir-"));
  const prevStateDir = process.env.STATE_DIR;
  t.after(() => {
    if (prevStateDir === undefined) delete process.env.STATE_DIR;
    else process.env.STATE_DIR = prevStateDir;
    rmSync(dir, { recursive: true, force: true });
    rmSync(stateDir, { recursive: true, force: true });
    rmSync(assetsDir, { recursive: true, force: true });
  });

  delete process.env.STATE_DIR;
  const state = new ModerationState(join(dir, "state.json"), {
    initialData: { version: 1, incidents: [], cases: [], manualKicks: [] },
  });

  // Defaults
  assert.equal(state.getVideoMode(), "file");
  assert.equal(state.getVideoMeta(), null);
  assert.equal(state.getVideoUrl(), `${DEFAULT_RENDER_URL}/download/video`);
  assert.equal(state.getVideoPath(assetsDir), join(assetsDir, "locket-video.mp4"));

  // STATE_DIR fallback when file exists there
  process.env.STATE_DIR = stateDir;
  const stateVideo = join(stateDir, "locket-video.mp4");
  writeFileSync(stateVideo, "state-video");
  assert.equal(state.getVideoPath(assetsDir), stateVideo);

  // Saved videoPath takes priority if it exists
  const savedVideo = join(dir, "custom.mp4");
  writeFileSync(savedVideo, "custom-video");
  state.setVideoPath(savedVideo);
  assert.equal(state.getVideoPath(assetsDir), savedVideo);

  // URL, mode, meta setters
  state.setVideoMode("url");
  assert.equal(state.getVideoMode(), "url");
  state.setVideoUrl("https://example.com/custom-video.mp4");
  assert.equal(state.getVideoUrl(), "https://example.com/custom-video.mp4");
  state.setVideoMeta({
    source: "zalo",
    size: 1234,
    updatedAt: 999,
    videoUrl: "https://example.com/custom-video.mp4",
    thumbnailUrl: "https://example.com/thumb.jpg",
    duration: 15,
    width: 720,
    height: 1280,
  });
  assert.equal(state.getVideoMeta().source, "zalo");
  assert.equal(state.getVideoMeta().duration, 15);

  // resetVideo restores defaults
  state.resetVideo();
  assert.equal(state.data.locketVideoPath, "");
  assert.equal(state.getVideoUrl(), `${DEFAULT_RENDER_URL}/download/video`);
  assert.equal(state.getVideoMode(), "file");
  assert.equal(state.getVideoMeta(), null);
});
