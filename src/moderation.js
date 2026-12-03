import { once } from "node:events";
import { createWriteStream, existsSync, mkdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { ThreadType } from "zca-js";
import { getVerifiedGroupInfo, isGroupAdmin as isAdmin } from "./group-roles.js";
import { getPublicBaseUrl } from "./moderation-state.js";

const { version } = createRequire(import.meta.url)("../package.json");

const MAX_DOWNLOAD_BYTES = 150 * 1024 * 1024; // 150 MB
const DOWNLOAD_TIMEOUT_MS = 60_000;
const OBJECT_TEXT_KEYS = ["description", "desc", "caption", "text", "msg", "title", "content"];
const VIDEO_URL_KEYS = [
  "videoUrl", "video_url", "hdUrl", "hd", "fileUrl", "file_url",
  "directUrl", "downloadUrl", "oriUrl", "normalUrl", "href", "url", "link",
];
const THUMB_URL_KEYS = ["thumbnailUrl", "thumbUrl", "thumb_url", "thumb"];
const IMAGE_EXT_RE = /\.(?:jpg|jpeg|png|webp|gif)(?:[?#].*)?$/i;

function isLocketPhrase(val) {
  return /^(?:locket\s*gold|locketgold)$/i.test(val);
}

function isCommandTrigger(val, allowLocketPhrase = false) {
  if (typeof val !== "string") return false;
  const trimmed = val.trim();
  if (!trimmed) return false;
  return trimmed.startsWith("/") || (allowLocketPhrase && isLocketPhrase(trimmed));
}

function findSlashCommandInObject(obj, allowLocketPhrase = false) {
  if (!obj || typeof obj !== "object") return "";
  for (const key of OBJECT_TEXT_KEYS) {
    const val = obj[key];
    if (isCommandTrigger(val, allowLocketPhrase)) {
      return val.trim();
    }
  }
  return "";
}

function safeJsonParse(raw) {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch {
    return null;
  }
}

export function getCommandText(message) {
  if (!message || !message.data) return "";
  const data = message.data;
  const isSelf = Boolean(message.isSelf);

  // 1. Direct string content (or JSON string inside content)
  if (typeof data.content === "string") {
    const trimmed = data.content.trim();
    if (isCommandTrigger(trimmed, isSelf)) return trimmed;
    const parsed = safeJsonParse(trimmed);
    if (parsed) {
      const fromObj = findSlashCommandInObject(parsed, isSelf);
      if (fromObj) return fromObj;
    }
  }

  // 2. Object content (e.g. chat.link, rich attachments)
  if (data.content && typeof data.content === "object") {
    const fromObj = findSlashCommandInObject(data.content, isSelf);
    if (fromObj) return fromObj;
  }

  // 3. Fallback fields on message.data
  for (const key of ["msg", "caption", "description", "desc"]) {
    if (isCommandTrigger(data[key], isSelf)) {
      return data[key].trim();
    }
  }

  // 4. Params field (often JSON string)
  const parsedParams = safeJsonParse(data.params);
  if (parsedParams) {
    const fromObj = findSlashCommandInObject(parsedParams, isSelf);
    if (fromObj) return fromObj;
  }

  // Với tin nhắn tự gửi (isSelf), tuyệt đối không trả về câu văn thường để tránh AI/video self-loop
  if (isSelf) return "";

  return typeof data.content === "string" ? data.content.trim() : "";
}

const COMMAND_RE = /^\/(kick|duyetkick|tuchoikick|vipham|tha|tatbot|batbot|status|help|ai|upvideo|upload)(?:\s|$)/i;

export function normalizeDownloadUrl(url) {
  if (!url || typeof url !== "string") return url;
  const driveMatch = url.match(/drive\.google\.com\/file\/d\/([a-zA-Z0-9_-]+)/);
  if (driveMatch) {
    return `https://drive.google.com/uc?export=download&id=${driveMatch[1]}`;
  }
  return url;
}

export function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return "0 B";
  const units = ["B", "KB", "MB", "GB"];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(2)} ${units[i]}`;
}

export async function downloadFileTo(url, targetPath) {
  const normUrl = normalizeDownloadUrl(url);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), DOWNLOAD_TIMEOUT_MS);
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  let fileStream = null;

  const closeAndCleanup = async () => {
    if (fileStream) {
      try {
        if (!fileStream.destroyed && !fileStream.closed) {
          fileStream.destroy();
          await once(fileStream, "close").catch(() => {});
        }
      } catch {}
    }
    if (existsSync(tmpPath)) {
      try { unlinkSync(tmpPath); } catch {}
    }
  };

  try {
    const res = await fetch(normUrl, {
      signal: controller.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
      },
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}: ${res.statusText}`);

    const contentType = String(res.headers?.get?.("content-type") || "").toLowerCase();
    if (contentType.includes("text/html")) {
      throw new Error("Link trả về trang HTML thay vì file video trực tiếp.");
    }

    const contentLength = Number(res.headers?.get?.("content-length"));
    if (Number.isFinite(contentLength) && contentLength > MAX_DOWNLOAD_BYTES) {
      throw new Error(`File vượt quá giới hạn ${formatBytes(MAX_DOWNLOAD_BYTES)}.`);
    }

    mkdirSync(dirname(targetPath), { recursive: true });
    let totalBytes = 0;
    let checkedHeader = false;

    const checkAndWriteChunk = async (rawChunk) => {
      const chunk = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk);
      if (chunk.length === 0) return;
      totalBytes += chunk.length;
      if (totalBytes > MAX_DOWNLOAD_BYTES) {
        controller.abort();
        throw new Error(`File vượt quá giới hạn ${formatBytes(MAX_DOWNLOAD_BYTES)}.`);
      }
      if (!checkedHeader) {
        checkedHeader = true;
        const head = chunk.subarray(0, 256).toString("utf8").trimStart().toLowerCase();
        if (head.startsWith("<!doctype") || head.startsWith("<html")) {
          controller.abort();
          throw new Error("Nội dung tải về là HTML, không phải file video.");
        }
      }
      if (!fileStream) {
        fileStream = createWriteStream(tmpPath);
      }
      if (!fileStream.write(chunk)) {
        await once(fileStream, "drain");
      }
    };

    if (res.body && typeof res.body.getReader === "function") {
      const reader = res.body.getReader();
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) await checkAndWriteChunk(value);
        }
      } finally {
        reader.releaseLock();
      }
    } else if (res.body && typeof res.body[Symbol.asyncIterator] === "function") {
      for await (const chunk of res.body) {
        await checkAndWriteChunk(chunk);
      }
    } else if (typeof res.arrayBuffer === "function") {
      const buffer = Buffer.from(await res.arrayBuffer());
      await checkAndWriteChunk(buffer);
    }

    if (totalBytes === 0 || !fileStream) {
      throw new Error("File tải về rỗng (0 bytes).");
    }

    fileStream.end();
    await once(fileStream, "finish");
    if (!fileStream.closed) {
      await once(fileStream, "close").catch(() => {});
    }
    renameSync(tmpPath, targetPath);
    return totalBytes;
  } catch (err) {
    await closeAndCleanup();
    throw err;
  } finally {
    clearTimeout(timeout);
  }
}

function isHttpVideoCandidate(val) {
  if (typeof val !== "string") return false;
  const trimmed = val.trim();
  return /^https?:\/\/\S+$/i.test(trimmed) && !IMAGE_EXT_RE.test(trimmed);
}

function parseObjectOrJson(val) {
  if (val && typeof val === "object") return val;
  return safeJsonParse(val);
}

function pickFirstUrl(obj, keys, filterFn) {
  if (!obj || typeof obj !== "object") return "";
  for (const key of keys) {
    const val = obj[key];
    if (typeof val === "string" && filterFn(val)) {
      return val.trim();
    }
  }
  return "";
}

function positiveNum(val) {
  const n = Number(val);
  return Number.isFinite(n) && n > 0 ? n : undefined;
}

export function extractVideoDetailsFromMessage(message) {
  if (!message || !message.data) return null;
  const d = message.data;
  const q = d.quote && typeof d.quote === "object" ? d.quote : null;
  const dContent = parseObjectOrJson(d.content);
  const qContent = q ? parseObjectOrJson(q.content) : null;

  const objects = [
    d,
    dContent,
    dContent && parseObjectOrJson(dContent.params),
    parseObjectOrJson(d.params),
    parseObjectOrJson(d.attach),
    q,
    qContent,
    qContent && parseObjectOrJson(qContent.params),
    q && parseObjectOrJson(q.attach),
    q && parseObjectOrJson(q.params),
  ].filter((item) => item && typeof item === "object");

  let videoUrl = "";
  for (const obj of objects) {
    videoUrl = pickFirstUrl(obj, VIDEO_URL_KEYS, isHttpVideoCandidate);
    if (videoUrl) break;
  }

  if (!videoUrl && typeof d.content === "string") {
    const trimmed = d.content.trim();
    if (!trimmed.startsWith("/") && isHttpVideoCandidate(trimmed)) {
      videoUrl = trimmed;
    }
  }

  if (!videoUrl) return null;

  let thumbnailUrl = "";
  let duration;
  let width;
  let height;
  for (const obj of objects) {
    if (!thumbnailUrl) {
      thumbnailUrl = pickFirstUrl(obj, THUMB_URL_KEYS, (v) => /^https?:\/\/\S+$/i.test(v.trim()));
    }
    if (duration === undefined) duration = positiveNum(obj.duration);
    if (width === undefined) width = positiveNum(obj.width);
    if (height === undefined) height = positiveNum(obj.height);
  }

  return {
    videoUrl,
    ...(thumbnailUrl ? { thumbnailUrl } : {}),
    ...(duration !== undefined ? { duration } : {}),
    ...(width !== undefined ? { width } : {}),
    ...(height !== undefined ? { height } : {}),
  };
}

export function parseManualTarget(message, cmd = "kick") {
  const text = message.data?.content;
  const mentions = message.data?.mentions;
  const regex = new RegExp(`^\\s*\\/${cmd}\\s+`, "i");
  if (message.type !== ThreadType.Group || typeof text !== "string" ||
      !regex.test(text) || !Array.isArray(mentions) || mentions.length !== 1) return null;
  const mention = mentions[0];
  const userId = String(mention.uid ?? "");
  if (!/^\d{5,}$/.test(userId) || mention.type === 1) return null; // Never accept @all.
  const start = Number(mention.pos);
  const length = Number(mention.len);
  if (!Number.isInteger(start) || !Number.isInteger(length) || length < 2 ||
      start < 0 || start + length > text.length ||
      text.slice(0, start).trim().toLowerCase() !== `/${cmd}` ||
      text.slice(start + length).trim() !== "") return null;
  return userId;
}

export function parseManualKickTarget(message) {
  return parseManualTarget(message, "kick");
}

function safeDisplayName(value) {
  return String(value ?? "").replace(/\s+/g, " ").trim().replace(/^@+/, "").slice(0, 60) || "Thành viên";
}

function caseDisplayName(item, info) {
  const member = info?.currentMems?.find((person) => String(person.id) === String(item.userId));
  return safeDisplayName(item.displayName || member?.dName || member?.zaloName);
}

function describeCase(item, info, { compact = false, windowHours = 24 } = {}) {
  const mentionText = `@${caseDisplayName(item, info)}`;
  const prefix = compact
    ? `#${item.id} | Nhóm ${item.groupId} | `
    : `HỒ SƠ VI PHẠM #${item.id}\nNhóm: ${item.groupId}\nNgười gửi: `;
  const mention = { pos: prefix.length, uid: String(item.userId), len: mentionText.length };
  if (compact) {
    return { msg: `${prefix}${mentionText} | hồ sơ ${item.evidence.length} tin | /duyetkick ${item.id} | /tuchoikick ${item.id}`, mention };
  }
  const evidence = item.evidence.map((entry, index) => {
    const time = new Date(entry.at).toLocaleString("vi-VN", { timeZone: "Asia/Ho_Chi_Minh" });
    return `${index + 1}. ${time} | tin ${entry.messageId} | ${entry.links.join(", ")}`;
  }).join("\n");
  return {
    msg: `${prefix}${mentionText}\n${item.evidence.length} lần gửi link bị cấm trong ${windowHours} giờ:\n${evidence}\n\nDuyệt kick: /duyetkick ${item.id}\nTừ chối: /tuchoikick ${item.id}\nBot KHÔNG tự kick khi chưa được duyệt.`,
    mention,
  };
}

function describeViolation(entry, info, { compact = false, windowHours = 24 } = {}) {
  if (entry.pendingCase) {
    const described = describeCase({ ...entry.pendingCase, displayName: entry.displayName || entry.pendingCase.displayName }, info, { compact, windowHours });
    described.msg += compact
      ? ` | hiện còn ${entry.count} lần trong ${windowHours} giờ`
      : `\nHiện còn ${entry.count} lần trong ${windowHours} giờ.`;
    return described;
  }
  const mentionText = `@${caseDisplayName(entry, info)}`;
  const prefix = compact
    ? `Nhóm ${entry.groupId} | `
    : `Nhóm: ${entry.groupId}\nNgười gửi: `;
  const mention = { pos: prefix.length, uid: String(entry.userId), len: mentionText.length };
  const status = `${entry.count}/3 lần trong ${windowHours} giờ; chưa có hồ sơ chờ duyệt`;
  return { msg: compact ? `${prefix}${mentionText} | ${status}` : `${prefix}${mentionText}\n${status}`, mention };
}

function combineCases(entries) {
  let msg = "";
  const mentions = [];
  for (const entry of entries) {
    if (msg) msg += "\n\n";
    const offset = msg.length;
    msg += entry.msg;
    mentions.push({ ...entry.mention, pos: offset + entry.mention.pos });
  }
  return { msg, mentions };
}

export function createModeration({ api, config, state, aiService, assetsDir, log = console }) {
  const ownId = String(api.getOwnId());
  const kicksInFlight = new Set();
  const windowHours = config.violationWindowHours ?? 24;

  async function groupInfo(groupId) {
    return getVerifiedGroupInfo(api, groupId);
  }

  async function reply(message, text) {
    try {
      await api.sendMessage(text, message.threadId, message.type);
    } catch (error) {
      log.error("Không gửi được phản hồi lệnh:", error.message);
    }
  }

  async function notifyAdmins(item) {
    if (!config.reviewGroupId) return 0;
    const summary = describeCase(item, undefined, { windowHours });
    try {
      await api.sendMessage(summary.msg, config.reviewGroupId, ThreadType.Group);
      return 1;
    } catch (error) {
      log.error("Không gửi được hồ sơ tới nhóm QTV:", error);
      return 0;
    }
  }

  async function onViolation(message, result) {
    if (!result?.links?.length) return; // Image-only deletions never increase link strikes.
    const groupId = String(message.threadId);
    const userId = String(message.data.uidFrom);
    const messageId = String(message.data.msgId);
    const displayName = message.data.dName ? safeDisplayName(message.data.dName) : undefined;
    if (config.dryRun) {
      log.info(`[XEM TRƯỚC] Sẽ ghi một vi phạm của ${userId} trong nhóm ${groupId}; chưa kick.`);
      return;
    }
    const maxViolations = config.maxViolations ?? 3;
    const autoKick = config.autoKick !== false;
    const recorded = state.recordViolation({ groupId, userId, messageId, links: result.links, displayName });
    if (recorded.duplicate) return;
    await state.flush();
    log.info(`[ĐẾM VI PHẠM ÂM THẦM] nhóm=${groupId} người_gửi=${userId} lượt=${recorded.count}/${maxViolations} trong ${windowHours} giờ`);

    if (recorded.count >= maxViolations) {
      if (autoKick) {
        try {
          const info = await groupInfo(groupId);
          validateKickTarget(info, userId);
          if (config.dryRun) {
            log.info(`[XEM TRƯỚC] Sẽ auto-kick ${userId} trong nhóm ${groupId} sau ${recorded.count} lần vi phạm.`);
          } else {
            await kickOne(userId, groupId);
            log.info(`[AUTO-KICK ÂM THẦM] Đã kick ${userId} khỏi nhóm ${groupId} sau ${recorded.count} lần vi phạm.`);
          }
          if (recorded.pendingCase) {
            state.setCaseStatus(recorded.pendingCase.id, "approved", { reviewedBy: ownId, reviewedAt: Date.now() });
            await state.flush();
          }
        } catch (error) {
          log.warn(`[AUTO-KICK THẤT BẠI] nhóm=${groupId} người_gửi=${userId}: ${error.message}; lưu hồ sơ để QTV duyệt.`);
        }
      } else if (recorded.newCase && config.reviewGroupId) {
        await notifyAdmins(recorded.pendingCase);
      }
    }
  }

  function validateKickTarget(info, userId) {
    if (userId === ownId || isAdmin(info, userId) || config.trustedUserIds.includes(userId)) {
      throw new Error("Không kick tài khoản bot, QTV hoặc người trong danh sách tin cậy.");
    }
  }

  async function kickOne(userId, groupId) {
    const key = `${groupId}:${userId}`;
    if (kicksInFlight.has(key)) throw new Error("Đã có lệnh kick đang chạy cho thành viên này.");
    kicksInFlight.add(key);
    try {
      const result = await api.removeUserFromGroup(userId, groupId); // Always one scalar user ID.
      if (!Array.isArray(result?.errorMembers)) throw new Error("Zalo không xác nhận rõ kết quả kick.");
      if (result.errorMembers.length) throw new Error(`Zalo không kick được ID ${result.errorMembers.join(", ")}`);
    } finally {
      kicksInFlight.delete(key);
    }
  }

  async function checkIsAdmin(groupId, userId) {
    if (userId === ownId || (Array.isArray(config.trustedUserIds) && config.trustedUserIds.includes(userId))) {
      return true;
    }
    try {
      const info = await groupInfo(groupId);
      return isAdmin(info, userId);
    } catch {
      return false;
    }
  }

  function resolveTargetGroupId(message, text) {
    if (message.type === ThreadType.Group) {
      return String(message.threadId);
    }
    const parts = text.split(/\s+/);
    if (parts[1] && /^\d+$/.test(parts[1].trim())) {
      return parts[1].trim();
    }
    if (config.groupIds.length === 1) {
      return config.groupIds[0];
    }
    return null;
  }

  function resolveVideoTargetPath() {
    if (process.env.STATE_DIR) {
      return resolve(process.env.STATE_DIR, "locket-video.mp4");
    }
    return resolve(assetsDir || resolve(process.cwd(), "assets"), "locket-video.mp4");
  }

  async function sendLocketVideo(message) {
    const videoMode = state?.getVideoMode?.() || "file";
    const videoPath = state?.getVideoPath?.(assetsDir);

    if (videoMode !== "url" && videoPath && existsSync(videoPath)) {
      try {
        await api.sendMessage({
          msg: "🎬 Video hướng dẫn Locket Gold:",
          attachments: [videoPath],
        }, message.threadId, message.type);
        return true;
      } catch (err) {
        log.warn?.("[LOCKET GOLD] Gửi file video thất bại, thử fallback:", err.message);
      }
    }

    const meta = state?.getVideoMeta?.();
    const hasZaloVideoUrl = meta?.source === "zalo"
      && typeof meta?.videoUrl === "string"
      && /^https?:\/\/\S+$/i.test(meta.videoUrl.trim());
    if (hasZaloVideoUrl && typeof api.sendVideo === "function") {
      try {
        await api.sendVideo({
          msg: "🎬 Video hướng dẫn Locket Gold:",
          videoUrl: meta.videoUrl.trim(),
          thumbnailUrl: meta.thumbnailUrl || meta.videoUrl.trim(),
          duration: meta.duration,
          width: meta.width,
          height: meta.height,
        }, message.threadId, message.type);
        return true;
      } catch (err) {
        log.warn?.("[LOCKET GOLD] Gửi api.sendVideo thất bại, chuyển sang gửi link:", err.message);
      }
    }

    const videoUrl = state?.getVideoUrl?.() || `${getPublicBaseUrl()}/download/video`;
    if (videoUrl) {
      await reply(message, `🎬 Video hướng dẫn Locket Gold:\n👉 ${videoUrl}`);
    } else {
      await reply(message, "❌ Hiện chưa có video hướng dẫn Locket Gold.");
    }
    return true;
  }

  async function handleCommand(message) {
    const text = getCommandText(message);
    const mentions = message.data?.mentions;
    const isGroup = message.type === ThreadType.Group;
    const senderId = String(message.data?.uidFrom || (message.isSelf ? ownId : message.threadId));
    const isOperator = senderId === ownId || (Array.isArray(config.trustedUserIds) && config.trustedUserIds.includes(senderId));
    const groupId = isGroup ? String(message.threadId) : "";

    const isConfiguredGroup = isGroup && config.groupIds.includes(groupId);
    const isGroupActive = !isGroup || isConfiguredGroup || Boolean(state?.isGroupActive?.(groupId, config.groupIds));
    const isGroupDisabled = isGroup && Boolean(state?.isGroupDisabled?.(groupId));

    // 1. Nhóm chưa được kích hoạt: chỉ Operator mới được tương tác (ví dụ /batbot)
    if (isGroup && !isGroupActive && !isOperator) {
      return false;
    }

    // 2. Nhóm bị tạm tắt (/tatbot): chỉ cho phép batbot, status, help
    if (isGroup && isGroupDisabled && !isOperator) {
      const matchedCmd = text ? text.match(COMMAND_RE) : null;
      const cmdName = matchedCmd ? matchedCmd[1].toLowerCase() : "";
      if (!["batbot", "status", "help"].includes(cmdName)) {
        return false;
      }
    }

    // 3. Trigger Locket Gold: nhả video hướng dẫn trực tiếp
    const trimmedText = typeof text === "string" ? text.trim() : "";
    if (/^\/?(?:locket\s*gold|locketgold)$/i.test(trimmedText) || /^\/locket$/i.test(trimmedText)) {
      return sendLocketVideo(message);
    }

    async function canUseAiInGroup(uId) {
      if (isOperator) return true;
      if (isGroup && config.adminOnly) {
        return checkIsAdmin(groupId, uId);
      }
      return true;
    }

    const isBotTagged = isGroup && Array.isArray(mentions) && mentions.some((m) => String(m.uid) === ownId);

    // Không kích hoạt AI tag nếu là tin do bot tự gửi (tránh bot tự trả lời bot)
    if (message.isSelf && isBotTagged) return false;

    // 4. Tag @Bot trong nhóm để trò chuyện AI
    if (aiService && isBotTagged) {
      if (!await canUseAiInGroup(senderId)) {
        await reply(message, "🔒 Nhóm hiện đang bật chế độ CHỈ QUẢN TRỊ VIÊN mới được trò chuyện với bot.");
        return true;
      }
      let prompt = typeof text === "string" ? text : "";
      for (const m of mentions) {
        if (String(m.uid) === ownId && typeof prompt === "string") {
          const mentionStr = prompt.slice(m.pos, m.pos + m.len);
          prompt = prompt.replace(mentionStr, "").trim();
        }
      }
      prompt = prompt.replace(/^@\S+\s*/, "").trim();
      if (!prompt) {
        await reply(message, "👋 Chào bạn! Bạn có thể hỏi mình bất cứ điều gì bằng cách tag @mình kèm câu hỏi, hoặc dùng lệnh: /ai <câu hỏi> nhé!");
        return true;
      }
      const cooldown = aiService.checkCooldown(senderId);
      if (!cooldown.allowed) {
        await reply(message, `⏳ Bạn hỏi nhanh quá, vui lòng chờ ${cooldown.waitSec} giây nhé!`);
        return true;
      }
      const senderName = message.data?.dName || "Thành viên";
      const answer = await aiService.ask(prompt, { senderName });
      await reply(message, answer);
      return true;
    }

    // 5. Nhắn tin riêng (DM) với Bot - chỉ mở cho aiDmUserIds / trustedUserIds
    if (aiService && !isGroup && typeof text === "string" && text.trim() && !text.trim().startsWith("/")) {
      const allowedDmUsers = Array.isArray(config.aiDmUserIds) && config.aiDmUserIds.length > 0
        ? config.aiDmUserIds
        : (Array.isArray(config.trustedUserIds) ? config.trustedUserIds : []);

      if (!allowedDmUsers.includes(senderId)) {
        log.info?.(`[AI DM] Bỏ qua tin nhắn riêng từ người dùng không được cấp quyền (${senderId}).`);
        return false;
      }

      const cooldown = aiService.checkCooldown(senderId);
      if (!cooldown.allowed) {
        await reply(message, `⏳ Bạn nhắn nhanh quá, vui lòng chờ ${cooldown.waitSec} giây nhé!`);
        return true;
      }
      const senderName = message.data?.dName || "Bạn";
      const answer = await aiService.ask(text.trim(), { senderName });
      await reply(message, answer);
      return true;
    }

    if (!text) return false;
    const matched = text.match(COMMAND_RE);
    if (!matched) return false;
    const command = matched[1].toLowerCase();
    log.info(`[LỆNH NHẬN ĐƯỢC] Lệnh="/${command}" | Nhóm=${message.threadId} | Người_gửi=${senderId} | isSelf=${Boolean(message.isSelf)}`);

    if (command === "kick") {
      const targetId = parseManualKickTarget(message);
      if (!config.groupIds.includes(groupId) || !targetId) {
        await reply(message, "Cú pháp: /kick @một_người (tag đúng một thành viên trong nhóm được bot quản lý).");
        return true;
      }
      try {
        const info = await groupInfo(groupId);
        if (!isAdmin(info, senderId) || !isAdmin(info, ownId)) throw new Error("Chỉ QTV nhóm có bot làm QTV mới được dùng lệnh này.");
        validateKickTarget(info, targetId);
        if (config.dryRun) {
          await reply(message, `[XEM TRƯỚC] QTV ${senderId} yêu cầu kick ${targetId}; dryRun=true nên chưa thực hiện.`);
          return true;
        }
        const actionId = state.startManualKick({ groupId, userId: targetId, adminId: senderId });
        await state.flush();
        try {
          await kickOne(targetId, groupId);
        } catch (error) {
          state.finishManualKick(actionId, { success: false, error: error.message });
          await state.flush();
          throw error;
        }
        try {
          state.finishManualKick(actionId, { success: true });
          await state.flush();
        } catch (error) {
          log.error("Zalo đã xác nhận kick nhưng không lưu được trạng thái:", error);
          await reply(message, `Zalo đã xác nhận kick ${targetId}, nhưng bot chưa lưu được trạng thái. Kiểm tra thành viên nhóm và file trạng thái trước khi ra lệnh tiếp.`);
          return true;
        }
        await reply(message, `Đã kick thành viên ${targetId} theo lệnh của QTV ${senderId}.`);
      } catch (error) {
        await reply(message, `Không kick: ${error.message}`);
      }
      return true;
    }

    if (command === "vipham") {
      const inOriginalGroup = isGroup && config.groupIds.includes(groupId);
      const groupsToCheck = inOriginalGroup ? [groupId] : config.groupIds;
      const authorized = new Map();
      let failedChecks = 0;
      for (const gid of groupsToCheck) {
        try {
          const info = await groupInfo(gid);
          if (isAdmin(info, senderId)) authorized.set(gid, info);
        } catch (error) {
          failedChecks++;
          log.error(`Không kiểm tra được quyền QTV của nhóm ${gid} khi liệt kê vi phạm:`, error);
        }
      }
      if (!authorized.size) {
        await reply(message, failedChecks
          ? "Không xác minh được quyền QTV trên Zalo. Kiểm tra kết nối và thử lại."
          : "Chỉ QTV của nhóm được bot quản lý mới xem được danh sách vi phạm.");
        return true;
      }
      const selected = state.listViolations()
        .filter((entry) => authorized.has(entry.groupId))
        .slice(0, 10);
      if (!selected.length) {
        await reply(message, `Chưa có lần gửi link bị cấm nào còn hiệu lực trong ${windowHours} giờ ở nhóm bạn quản lý.`);
        return true;
      }
      const summary = combineCases(selected.map((entry) => describeViolation(entry, authorized.get(entry.groupId), { compact: inOriginalGroup, windowHours })));
      try {
        if (inOriginalGroup) {
          await api.sendMessage(summary, message.threadId, ThreadType.Group);
        } else {
          await api.sendMessage(summary.msg, senderId, ThreadType.User);
          await reply(message, `Đã gửi riêng ${selected.length} thành viên có vi phạm còn hiệu lực cho QTV.`);
        }
      } catch (error) {
        log.error("Không gửi được danh sách vi phạm riêng:", error);
        await reply(message, inOriginalGroup
          ? "Không gửi được danh sách có tag vào nhóm. Hãy kiểm tra quyền nhắn tin của bot."
          : "Không gửi được danh sách riêng. Hãy kiểm tra quyền nhắn tin với tài khoản bot.");
      }
      return true;
    }

    if (command === "tha") {
      const targetId = parseManualTarget(message, "tha");
      if (!config.groupIds.includes(groupId) || !targetId) {
        await reply(message, "Cú pháp: /tha @thành_viên (tag đúng một người trong nhóm để xóa lịch sử vi phạm).");
        return true;
      }
      try {
        const info = await groupInfo(groupId);
        if (!isAdmin(info, senderId)) throw new Error("Chỉ QTV nhóm mới được dùng lệnh này.");
        const count = state.clearViolations(groupId, targetId);
        await state.flush();
        await reply(message, `Đã xóa lịch sử vi phạm cho thành viên ${targetId} (${count} lượt vi phạm đã được hủy).`);
      } catch (error) {
        await reply(message, `Không thực hiện được: ${error.message}`);
      }
      return true;
    }

    if (command === "tatbot") {
      const targetGroupId = resolveTargetGroupId(message, text);
      if (!targetGroupId) {
        await reply(message, "Cú pháp trong tin nhắn riêng: /tatbot <Mã_Nhóm>");
        return true;
      }
      try {
        if (!isOperator) {
          const info = await groupInfo(targetGroupId);
          if (!isAdmin(info, senderId)) throw new Error("Chỉ QTV nhóm mới có quyền tắt bot.");
        }
        state.disableGroup(targetGroupId);
        await state.flush();
        await reply(message, `⏸️ Đã TẠM DỪNG bảo vệ nhóm ${targetGroupId}.\nBot sẽ không xóa ảnh, link hay kick thành viên cho đến khi bật lại bằng lệnh /batbot.`);
      } catch (error) {
        await reply(message, `Không tắt được bot: ${error.message}`);
      }
      return true;
    }

    if (command === "batbot") {
      const targetGroupId = resolveTargetGroupId(message, text);
      if (!targetGroupId) {
        await reply(message, "Cú pháp trong tin nhắn riêng: /batbot <Mã_Nhóm>");
        return true;
      }
      try {
        if (!isOperator) {
          const info = await groupInfo(targetGroupId);
          if (!isAdmin(info, senderId)) throw new Error("Chỉ QTV nhóm mới có quyền bật bot.");
        }
        state.enableGroup(targetGroupId);
        state.activateGroup?.(targetGroupId);
        if (!config.groupIds.includes(targetGroupId)) {
          config.groupIds.push(targetGroupId);
        }
        await state.flush();
        await reply(message, `▶️ Đã KÍCH HOẠT LẠI bảo vệ nhóm ${targetGroupId}.\nBot sẽ tiếp tục nhận lệnh, trò chuyện AI, xóa link và chặn ảnh spam.`);
      } catch (error) {
        await reply(message, `Không bật được bot: ${error.message}`);
      }
      return true;
    }

    if (command === "ai") {
      const prompt = text.replace(COMMAND_RE, "").trim();
      if (!prompt) {
        await reply(message, "💡 Cú pháp: /ai <câu hỏi của bạn>\nVí dụ: /ai giải thích hiện tượng nhật thực");
        return true;
      }
      if (!aiService) {
        await reply(message, "🤖 Module AI chưa được khởi tạo trên hệ thống.");
        return true;
      }
      if (isGroup && !await canUseAiInGroup(senderId)) {
        await reply(message, "🔒 Nhóm hiện đang bật chế độ CHỈ QUẢN TRỊ VIÊN mới được trò chuyện với bot.");
        return true;
      }
      if (!isGroup) {
        const allowedDmUsers = Array.isArray(config.aiDmUserIds) && config.aiDmUserIds.length > 0
          ? config.aiDmUserIds
          : (Array.isArray(config.trustedUserIds) ? config.trustedUserIds : []);
        if (!allowedDmUsers.includes(senderId)) {
          await reply(message, "🔒 Tính năng nhắn tin riêng với AI chỉ mở cho Quản trị viên điều hành bot. Bạn có thể dùng lệnh /ai hoặc tag @bot trong nhóm nhé!");
          return true;
        }
      }
      const cooldown = aiService.checkCooldown(senderId);
      if (!cooldown.allowed) {
        await reply(message, `⏳ Bạn hỏi nhanh quá, vui lòng chờ ${cooldown.waitSec} giây nữa nhé!`);
        return true;
      }
      const senderName = message.data?.dName || "Thành viên";
      const answer = await aiService.ask(prompt, { senderName });
      await reply(message, answer);
      return true;
    }

    if (command === "upvideo") {
      if (!isOperator) {
        await reply(message, "⛔ Chỉ Chủ sở hữu bot mới có quyền cập nhật video.");
        return true;
      }
      const arg = text.replace(/^\/upvideo\s*/i, "").trim();
      if (/^(?:default|reset)$/i.test(arg)) {
        const resetResult = state?.resetVideo?.();
        await state?.flush?.();
        const fallbackUrl = resetResult?.videoUrl || `${getPublicBaseUrl()}/download/video`;
        await reply(message, `🔄 ĐÃ ĐẶT LẠI VIDEO VỀ MẶC ĐỊNH HỆ THỐNG:\n👉 ${fallbackUrl}`);
        return true;
      }

      const videoDetails = !arg ? extractVideoDetailsFromMessage(message) : null;
      if (arg && !/^https?:\/\/\S+$/i.test(arg)) {
        await reply(message, "❌ Link video không hợp lệ. Vui lòng nhập URL bắt đầu bằng http:// hoặc https:// (ví dụ: `/upvideo https://example.com/video.mp4`).");
        return true;
      }
      const targetUrl = arg || videoDetails?.videoUrl || "";
      const baseUrl = getPublicBaseUrl();

      if (!targetUrl) {
        const currentMode = state?.getVideoMode?.() || "file";
        const currentUrl = state?.getVideoUrl?.() || `${baseUrl}/download/video`;
        const currentPath = state?.getVideoPath?.(assetsDir) || "";
        const hasFile = Boolean(currentPath && existsSync(currentPath));
        await reply(message, `🎬 CÁCH CẬP NHẬT VIDEO HƯỚNG DẪN LOCKET GOLD:
- Trạng thái hiện tại: chế độ=${currentMode} | file=${hasFile ? "✅ Có sẵn" : "❌ Chưa có"} | link=${currentUrl}

1. Gửi video trực tiếp qua Zalo cho bot kèm chú thích: /upvideo (hoặc reply tin nhắn video rồi gõ /upvideo).
2. Gõ lệnh kèm link tải: /upvideo <link tải file .mp4 hoặc link xem online>
3. Đặt lại mặc định: /upvideo default
4. Mở trang Web Upload trên điện thoại/máy tính:
👉 ${baseUrl}/upload`);
        return true;
      }

      await reply(message, "⏳ Đang tải và xử lý video mới, vui lòng chờ trong giây lát...");
      const targetPath = resolveVideoTargetPath();
      const now = Date.now();
      try {
        const size = await downloadFileTo(targetUrl, targetPath);
        state?.setVideoPath?.(targetPath);
        state?.setVideoUrl?.(`${baseUrl}/download/video`);
        state?.setVideoMode?.("file");
        state?.setVideoMeta?.({
          source: videoDetails ? "zalo" : "url",
          size,
          updatedAt: now,
          videoUrl: targetUrl,
          thumbnailUrl: videoDetails?.thumbnailUrl,
          duration: videoDetails?.duration,
          width: videoDetails?.width,
          height: videoDetails?.height,
        });
        await state?.flush?.();
        await reply(message, `🎉 ĐÃ TẢI VÀ CẬP NHẬT VIDEO MỚI THÀNH CÔNG!\n📁 Dung lượng: ${formatBytes(size)}\n👉 Khi có người gõ locket gold, bot sẽ tự động gửi video này.`);
      } catch (err) {
        // Không ghi đè file cũ nếu tải thất bại; chuyển sang chế độ URL
        state?.setVideoMode?.("url");
        state?.setVideoUrl?.(targetUrl);
        state?.setVideoMeta?.({
          source: "url",
          size: 0,
          updatedAt: now,
          videoUrl: targetUrl,
          thumbnailUrl: videoDetails?.thumbnailUrl,
          duration: videoDetails?.duration,
          width: videoDetails?.width,
          height: videoDetails?.height,
        });
        await state?.flush?.();
        await reply(message, `⚠️ Không thể tải trực tiếp file từ link (${err.message}).\n✅ Bot đã chuyển sang lưu làm link video xem online:\n👉 ${targetUrl}`);
      }
      return true;
    }

    if (command === "upload") {
      if (!isOperator) {
        await reply(message, "⛔ Chỉ Chủ sở hữu bot mới có quyền truy cập trang tải lên.");
        return true;
      }
      const token = process.env.UPLOAD_TOKEN;
      const uploadUrl = token
        ? `${getPublicBaseUrl()}/upload?token=${encodeURIComponent(token)}`
        : `${getPublicBaseUrl()}/upload`;
      await reply(message, `🌐 TRANG WEB TẢI LÊN VIDEO HƯỚNG DẪN LOCKET GOLD:\n\n👉 ${uploadUrl}\n\n📱 Mở link trên bằng trình duyệt điện thoại (Safari / Chrome) hoặc máy tính để tải video .mp4 lên hoặc dán link video online.`);
      return true;
    }

    if (command === "status") {
      const targetGid = String(message.threadId);
      const isPaused = isGroup && Boolean(state?.isGroupDisabled?.(targetGid));
      const groupLine = isGroup
        ? `\n- Bảo vệ nhóm này: ${isPaused ? "⏸️ ĐANG TẮT (/batbot để bật lại)" : "🟢 ĐANG BẬT (/tatbot để tạm tắt)"}`
        : "";
      const aiProvider = aiService?.getProviderName?.() || "Google Gemini Flash (Miễn phí 100%)";
      const aiStatus = aiService?.isConfigured?.() ? `🟢 ĐÃ KÍCH HOẠT (${aiProvider})` : "⚪ Chưa cấu hình";
      await reply(message, `🛡️ ZALO LINK GUARD BOT (v${version})\n- Trạng thái tổng: Đang hoạt động${groupLine}\n- Trợ lý AI: ${aiStatus}\n- Nhóm đang quản lý: ${config.groupIds.length} nhóm\n- Lọc link không phép: BẬT\n- Chặn ảnh & Album spam: ${config.blockImages !== false ? "BẬT" : "TẮT"}\n- Tự động kick vi phạm: ${config.autoKick !== false ? `BẬT (${config.maxViolations ?? 3} lần/${config.violationWindowHours ?? 24}h)` : "TẮT"}\n- Chế độ im lặng: ${config.silentModeration ? "BẬT (100% Silent)" : "TẮT"}`);
      return true;
    }

    if (command === "help") {
      await reply(message, `📖 CÁC LỆNH QUẢN TRỊ VIÊN & TIỆN ÍCH:
- locket gold (hoặc /locketgold) : Nhận video hướng dẫn Locket Gold.
- /upvideo [link | default] : Cập nhật video hướng dẫn mới (gửi video kèm /upvideo, reply video, hoặc dán link).
- /upload : Lấy link trang web tải lên video từ điện thoại/máy tính.
- /ai <câu hỏi> : Trò chuyện với Trợ lý AI Google Gemini Flash (hoặc tag @bot).
- /tatbot / /batbot : Tạm dừng / kích hoạt lại bảo vệ nhóm.
- /kick @tên : Kick thành viên vi phạm khỏi nhóm.
- /duyetkick <MA> / /tuchoikick <MA> : Duyệt hoặc từ chối hồ sơ vi phạm.
- /vipham / /tha @tên : Xem danh sách vi phạm và xóa điểm vi phạm.
- /status : Xem trạng thái hoạt động của bot.`);
      return true;
    }

    const caseId = text.slice(matched[0].length).trim().toUpperCase();
    if (!/^[A-F0-9]{8}$/.test(caseId)) {
      await reply(message, `Cú pháp: /${command} MA_HO_SO`);
      return true;
    }
    const item = state.getCase(caseId);
    if (!item || item.status !== "pending") {
      await reply(message, "Hồ sơ không tồn tại, đã hết hạn hoặc đã được xử lý.");
      return true;
    }
    if (message.type === ThreadType.Group && message.threadId !== item.groupId && message.threadId !== config.reviewGroupId) {
      await reply(message, "Hãy duyệt trong nhóm gốc, nhóm QTV hoặc nhắn riêng cho bot.");
      return true;
    }
    try {
      const info = await groupInfo(item.groupId);
      if (!isAdmin(info, senderId) || !isAdmin(info, ownId)) throw new Error("Chỉ QTV nhóm có bot làm QTV mới được duyệt.");
      if (command === "tuchoikick") {
        state.setCaseStatus(caseId, "rejected", { reviewedBy: senderId, reviewedAt: Date.now() });
        await state.flush();
        await reply(message, `Đã từ chối hồ sơ #${caseId}; bộ đếm vi phạm của thành viên được đặt lại.`);
        return true;
      }
      validateKickTarget(info, item.userId);
      const requiredCount = config.maxViolations ?? 3;
      if (item.evidence.length < requiredCount) throw new Error(`Hồ sơ thiếu ít nhất ${requiredCount} lần vi phạm.`);
      if (config.dryRun) {
        await reply(message, `[XEM TRƯỚC] Hồ sơ #${caseId} đủ điều kiện nhưng dryRun=true; chưa kick.`);
        return true;
      }
      if (state.getCase(caseId)?.status !== "pending") {
        throw new Error("Hồ sơ đã được QTV khác xử lý.");
      }
      state.setCaseStatus(caseId, "executing", { reviewedBy: senderId, reviewedAt: Date.now() });
      await state.flush();
      try {
        await kickOne(item.userId, item.groupId);
      } catch (error) {
        state.setCaseStatus(caseId, "pending", { lastError: error.message });
        await state.flush();
        throw error;
      }
      try {
        state.setCaseStatus(caseId, "kicked");
        await state.flush();
      } catch (error) {
        log.error("Zalo đã xác nhận kick nhưng không lưu được hồ sơ:", error);
        await reply(message, `Zalo đã xác nhận kick thành viên ${item.userId}, nhưng bot chưa lưu được hồ sơ #${caseId}. Kiểm tra trạng thái nhóm trước khi duyệt lại.`);
        return true;
      }
      await reply(message, `Đã kick thành viên ${item.userId} theo hồ sơ #${caseId}, QTV ${senderId} duyệt.`);
    } catch (error) {
      await reply(message, `Không xử lý hồ sơ #${caseId}: ${error.message}`);
    }
    return true;
  }

  return { handleCommand, onViolation };
}
