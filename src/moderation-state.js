import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { randomBytes } from "node:crypto";

const DAY_MS = 24 * 60 * 60 * 1000;
const LEGACY_RENDER_URL = "https://zalo-link-guard-1.onrender.com";

export const DEFAULT_RENDER_URL = "https://zalo-link-guard-netf.onrender.com";

export function getPublicBaseUrl(env = process.env) {
  const raw = typeof env?.RENDER_EXTERNAL_URL === "string" ? env.RENDER_EXTERNAL_URL.trim() : "";
  return raw ? raw.replace(/\/+$/, "") : DEFAULT_RENDER_URL;
}

function defaultVideoUrl() {
  return `${getPublicBaseUrl()}/download/video`;
}

function shouldMigrateVideoUrl(url) {
  return typeof url !== "string" || !url.trim() || url.includes(LEGACY_RENDER_URL);
}

export class ModerationState {
  constructor(filePath, { now = Date.now, windowHours = 24, initialData, saveHook } = {}) {
    this.filePath = filePath;
    this.now = now;
    this.windowMs = windowHours * 60 * 60 * 1000;
    this.saveHook = saveHook;
    this.pendingSave = Promise.resolve();
    this.data = initialData ?? (existsSync(filePath)
      ? JSON.parse(readFileSync(filePath, "utf8"))
      : { version: 1, incidents: [], cases: [], manualKicks: [], disabledGroups: [] });
    if (this.data.version !== 1 || !Array.isArray(this.data.incidents) ||
        !Array.isArray(this.data.cases) || !Array.isArray(this.data.manualKicks)) {
      throw new Error("File moderation-state.json không hợp lệ; bot dừng để tránh xử lý sai.");
    }
    if (!Array.isArray(this.data.disabledGroups)) {
      this.data.disabledGroups = [];
    }
    if (!Array.isArray(this.data.activeGroups)) {
      this.data.activeGroups = [];
    }
    if (typeof this.data.locketVideoPath !== "string") {
      this.data.locketVideoPath = "";
    }
    if (shouldMigrateVideoUrl(this.data.locketVideoUrl)) {
      this.data.locketVideoUrl = defaultVideoUrl();
    }
    if (this.data.locketVideoMode !== "file" && this.data.locketVideoMode !== "url") {
      this.data.locketVideoMode = "file";
    }
    if (this.data.locketVideoMeta === undefined || (this.data.locketVideoMeta !== null && typeof this.data.locketVideoMeta !== "object")) {
      this.data.locketVideoMeta = null;
    }
  }

  isGroupDisabled(groupId) {
    return this.data.disabledGroups.includes(String(groupId));
  }

  disableGroup(groupId) {
    const gid = String(groupId);
    if (!this.data.disabledGroups.includes(gid)) {
      this.data.disabledGroups.push(gid);
      this.save();
    }
    return true;
  }

  enableGroup(groupId) {
    const gid = String(groupId);
    this.data.disabledGroups = this.data.disabledGroups.filter((id) => id !== gid);
    this.save();
    return true;
  }

  isGroupActive(groupId, configuredGroupIds = []) {
    const gid = String(groupId);
    if (this.isGroupDisabled(gid)) return false;
    if (Array.isArray(configuredGroupIds) && configuredGroupIds.includes(gid)) return true;
    return Array.isArray(this.data.activeGroups) && this.data.activeGroups.includes(gid);
  }

  activateGroup(groupId) {
    const gid = String(groupId);
    if (!Array.isArray(this.data.activeGroups)) {
      this.data.activeGroups = [];
    }
    if (!this.data.activeGroups.includes(gid)) {
      this.data.activeGroups.push(gid);
    }
    if (Array.isArray(this.data.disabledGroups)) {
      this.data.disabledGroups = this.data.disabledGroups.filter((id) => id !== gid);
    }
    this.save();
    return true;
  }

  deactivateGroup(groupId) {
    const gid = String(groupId);
    if (Array.isArray(this.data.activeGroups)) {
      this.data.activeGroups = this.data.activeGroups.filter((id) => id !== gid);
    }
    this.disableGroup(gid);
    return true;
  }

  save() {
    if (this.saveHook) {
      const snapshot = structuredClone(this.data);
      // A failed write is reported to its caller. A later snapshot still gets
      // a chance to persist the complete in-memory state after recovery.
      this.pendingSave = this.pendingSave.catch(() => {}).then(() => this.saveHook(snapshot));
      this.pendingSave.catch(() => {}); // Callers observe failures via flush().
      return this.pendingSave;
    }
    const temporary = `${this.filePath}.tmp`;
    writeFileSync(temporary, `${JSON.stringify(this.data, null, 2)}\n`, { mode: 0o600 });
    renameSync(temporary, this.filePath);
  }

  async flush() {
    await this.pendingSave;
  }

  prune() {
    const now = this.now();
    this.data.incidents = this.data.incidents.filter((item) => item.at > now - this.windowMs);
    for (const item of this.data.cases) {
      if (item.status === "pending" && item.expiresAt <= now) item.status = "expired";
    }
    this.data.cases = this.data.cases.filter((item) => item.status === "pending" || item.createdAt > now - 30 * DAY_MS);
    this.data.manualKicks = this.data.manualKicks.filter((item) => item.at > now - 30 * DAY_MS).slice(-200);
  }

  recordViolation({ groupId, userId, messageId, links, displayName }) {
    this.prune();
    if (this.data.incidents.some((item) => item.groupId === groupId && item.messageId === messageId)) {
      return { duplicate: true };
    }
    const incident = {
      groupId, userId, messageId, displayName, at: this.now(),
      links: links.slice(0, 2).map((item) => item.url.slice(0, 120)),
    };
    this.data.incidents.push(incident);
    const recent = this.data.incidents.filter((item) => item.groupId === groupId && item.userId === userId);
    let pendingCase = this.data.cases.find((item) => item.groupId === groupId && item.userId === userId && item.status === "pending");
    let newCase = false;
    if (recent.length >= 3 && !pendingCase) {
      pendingCase = {
        id: randomBytes(4).toString("hex").toUpperCase(),
        groupId, userId, displayName, status: "pending", createdAt: this.now(),
        expiresAt: this.now() + this.windowMs,
        evidence: recent.slice(-3), notifiedIds: [],
      };
      this.data.cases.push(pendingCase);
      newCase = true;
    }
    this.save();
    return { duplicate: false, count: recent.length, pendingCase, newCase };
  }

  getCase(id) {
    this.prune();
    return this.data.cases.find((item) => item.id === String(id).toUpperCase());
  }

  listPending() {
    this.prune();
    return this.data.cases.filter((item) => item.status === "pending");
  }

  listViolations() {
    this.prune();
    const byMember = new Map();
    const entryFor = (groupId, userId) => {
      const key = JSON.stringify([groupId, userId]);
      if (!byMember.has(key)) byMember.set(key, {
        groupId, userId, count: 0, displayName: undefined, lastAt: 0, pendingCase: null,
      });
      return byMember.get(key);
    };
    for (const incident of this.data.incidents) {
      const entry = entryFor(incident.groupId, incident.userId);
      entry.count++;
      if (incident.at >= entry.lastAt) {
        entry.lastAt = incident.at;
        if (incident.displayName) entry.displayName = incident.displayName;
      }
    }
    for (const item of this.data.cases) {
      if (item.status !== "pending") continue;
      const entry = entryFor(item.groupId, item.userId);
      entry.pendingCase = item;
      if (!entry.displayName) entry.displayName = item.displayName;
      entry.lastAt = Math.max(entry.lastAt, item.createdAt);
    }
    return [...byMember.values()].sort((a, b) => b.lastAt - a.lastAt);
  }

  markNotified(id, adminId) {
    const item = this.getCase(id);
    if (!item || item.status !== "pending") return;
    if (!item.notifiedIds.includes(adminId)) item.notifiedIds.push(adminId);
    this.save();
  }

  setCaseStatus(id, status, extra = {}) {
    const item = this.getCase(id);
    if (!item) return null;
    item.status = status;
    Object.assign(item, extra);
    if (status === "rejected" || status === "kicked") {
      this.data.incidents = this.data.incidents.filter((entry) =>
        entry.groupId !== item.groupId || entry.userId !== item.userId);
    }
    this.save();
    return item;
  }

  clearViolations(groupId, userId) {
    this.prune();
    const removedCount = this.data.incidents.filter((entry) =>
      entry.groupId === groupId && entry.userId === userId).length;
    this.data.incidents = this.data.incidents.filter((entry) =>
      entry.groupId !== groupId || entry.userId !== userId);
    for (const item of this.data.cases) {
      if (item.groupId === groupId && item.userId === userId && item.status === "pending") {
        item.status = "cleared";
        item.clearedAt = this.now();
      }
    }
    this.save();
    return removedCount;
  }

  startManualKick({ groupId, userId, adminId }) {
    this.prune();
    const item = {
      id: randomBytes(6).toString("hex").toUpperCase(),
      groupId, userId, adminId, at: this.now(), status: "executing",
    };
    this.data.manualKicks.push(item);
    this.save();
    return item.id;
  }

  finishManualKick(id, { success, error } = {}) {
    const action = this.data.manualKicks.find((item) => item.id === id);
    if (!action || action.status !== "executing") throw new Error("Không tìm thấy lệnh kick đang chạy.");
    action.status = success ? "kicked" : "failed";
    if (error) action.error = error;
    if (success) {
      for (const item of this.data.cases) {
        if (item.groupId === action.groupId && item.userId === action.userId && item.status === "pending") {
          item.status = "kicked_manually";
          item.reviewedBy = action.adminId;
          item.reviewedAt = this.now();
        }
      }
      this.data.incidents = this.data.incidents.filter((entry) =>
        entry.groupId !== action.groupId || entry.userId !== action.userId);
    }
    this.save();
  }

  setVideoPath(filePath) {
    this.data.locketVideoPath = String(filePath || "").trim();
    this.save();
    return this.data.locketVideoPath;
  }

  getVideoPath(assetsDir) {
    const saved = typeof this.data.locketVideoPath === "string" ? this.data.locketVideoPath.trim() : "";
    if (saved && existsSync(saved)) {
      return saved;
    }
    if (process.env.STATE_DIR) {
      const stateVideo = resolve(process.env.STATE_DIR, "locket-video.mp4");
      if (existsSync(stateVideo)) return stateVideo;
    }
    return assetsDir
      ? resolve(assetsDir, "locket-video.mp4")
      : resolve(process.cwd(), "assets", "locket-video.mp4");
  }

  setVideoUrl(url) {
    this.data.locketVideoUrl = String(url || "").trim();
    this.save();
    return this.data.locketVideoUrl;
  }

  getVideoUrl() {
    if (shouldMigrateVideoUrl(this.data.locketVideoUrl)) {
      return defaultVideoUrl();
    }
    return this.data.locketVideoUrl.trim();
  }

  setVideoMode(mode) {
    this.data.locketVideoMode = mode === "url" ? "url" : "file";
    this.save();
    return this.data.locketVideoMode;
  }

  getVideoMode() {
    return this.data.locketVideoMode === "url" ? "url" : "file";
  }

  setVideoMeta(meta) {
    this.data.locketVideoMeta = meta && typeof meta === "object" ? { ...meta } : null;
    this.save();
    return this.data.locketVideoMeta;
  }

  getVideoMeta() {
    return this.data.locketVideoMeta && typeof this.data.locketVideoMeta === "object"
      ? this.data.locketVideoMeta
      : null;
  }

  resetVideo() {
    this.data.locketVideoPath = "";
    this.data.locketVideoUrl = defaultVideoUrl();
    this.data.locketVideoMode = "file";
    this.data.locketVideoMeta = null;
    this.save();
    return {
      videoPath: "",
      videoUrl: this.data.locketVideoUrl,
      videoMode: "file",
      videoMeta: null,
    };
  }
}
