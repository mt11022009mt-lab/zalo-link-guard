import test from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEFAULT_RENDER_URL, ModerationState } from "../src/moderation-state.js";
import {
  createModeration,
  extractVideoDetailsFromMessage,
  getCommandText,
  parseManualKickTarget,
} from "../src/moderation.js";
import { checkMessage } from "../src/policy.js";
import { AIService } from "../src/ai-service.js";

const GROUP = "700001";
const BOT = "900001";
const OWNER = "900002";
const ADMIN = "900003";
const MEMBER = "900004";
const config = { groupIds: [GROUP], trustedUserIds: [], allowedDomains: [], dryRun: false };
const logger = { info() {}, error() {} };

function fixture(t, overrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), "zalo-link-guard-"));
  const assetsDir = join(directory, "assets");
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const state = new ModerationState(join(directory, "state.json"), {
    now: () => 1_000_000_000, windowHours: overrides.violationWindowHours ?? 24,
  });
  const sent = [];
  const sentVideos = [];
  const kicked = [];
  const groupSettingsUpdated = [];
  const api = {
    getOwnId: () => BOT,
    getGroupInfo: async (id) => ({
      gridInfoMap: {
        [id]: {
          creatorId: OWNER,
          adminIds: [BOT, ADMIN],
          setting: { lockSendMsg: 0, blockName: 1, signAdminMsg: 1 },
        },
      },
    }),
    sendMessage: async (text, id, type) => { sent.push({ text, id, type }); },
    sendVideo: async (payload, id, type) => { sentVideos.push({ payload, id, type }); },
    removeUserFromGroup: async (id, groupId) => { kicked.push({ id, groupId }); return { errorMembers: [] }; },
    updateGroupSettings: async (settings, groupId) => { groupSettingsUpdated.push({ settings, groupId }); return ""; },
  };
  const moderation = createModeration({
    api,
    config: { ...config, ...overrides },
    state,
    aiService: overrides.aiService,
    assetsDir,
    log: logger,
  });
  return { api, state, sent, sentVideos, kicked, groupSettingsUpdated, moderation, assetsDir, directory };
}

const linkMessage = (id) => ({
  type: 1, isSelf: false, threadId: GROUP,
  data: { msgId: String(id), uidFrom: MEMBER, dName: "Người gửi", content: "https://spam.site/a" },
});
const approval = (command, sender = ADMIN) => ({
  type: 1, isSelf: false, threadId: GROUP, data: { uidFrom: sender, content: command },
});
const manualKick = (sender = ADMIN, mentions = [{ uid: MEMBER, pos: 6, len: 7, type: 0 }]) => ({
  type: 1, isSelf: false, threadId: GROUP,
  data: { uidFrom: sender, content: "/kick @Member", mentions },
});
const manualTha = (sender = ADMIN, mentions = [{ uid: MEMBER, pos: 5, len: 7, type: 0 }]) => ({
  type: 1, isSelf: false, threadId: GROUP,
  data: { uidFrom: sender, content: "/tha @Member", mentions },
});

test("three zalo.me messages create a review case when autoKick is false; only a live admin approval kicks one member", async (t) => {
  const { state, sent, kicked, moderation } = fixture(t, { allowedDomains: ["zalo.me"], autoKick: false });
  let lastMessage;
  let lastResult;
  for (let id = 1; id <= 3; id++) {
    const message = linkMessage(id);
    message.data.content = id === 2 ? { href: "https://zalo.me/abc" } : "https://zalo.me/abc";
    if (id === 2) message.data.msgType = "chat.recommended";
    const result = checkMessage(message, { ...config, allowedDomains: ["zalo.me"] });
    assert.ok(result);
    await moderation.onViolation(message, result);
    lastMessage = message;
    lastResult = result;
  }
  await moderation.onViolation(lastMessage, lastResult); // Duplicate webhook delivery.

  const pending = state.listPending();
  assert.equal(pending.length, 1);
  assert.equal(pending[0].evidence.length, 3);
  assert.equal(pending[0].displayName, "Người gửi");
  assert.equal(state.listViolations()[0].count, 3);
  assert.equal(kicked.length, 0);
  assert.equal(sent.length, 0); // Không gửi tin cảnh báo hay DM tự động

  await moderation.handleCommand(approval("/vipham"));
  const list = sent.at(-1);
  assert.equal(list.id, GROUP);
  assert.equal(typeof list.text, "object");
  assert.equal(list.text.msg.includes(MEMBER), false);
  assert.equal(list.text.msg.includes("hiện còn 3 lần"), true);
  assert.equal(list.text.msg.includes("hồ sơ 3 tin"), true);
  assert.deepEqual(list.text.mentions, [{
    pos: list.text.msg.indexOf("@Người gửi"), uid: MEMBER, len: "@Người gửi".length,
  }]);

  await moderation.handleCommand(approval(`/duyetkick ${pending[0].id}`, MEMBER));
  assert.equal(kicked.length, 0);
  await moderation.handleCommand(approval(`/duyetkick ${pending[0].id}`));
  assert.deepEqual(kicked, [{ id: MEMBER, groupId: GROUP }]);
  await moderation.handleCommand(approval(`/duyetkick ${pending[0].id}`));
  assert.equal(kicked.length, 1);
});

test("three strikes auto-kicks member silently without sending group notices or DMs", async (t) => {
  const { state, sent, kicked, moderation } = fixture(t);
  for (let id = 1; id <= 3; id++) {
    const message = linkMessage(id);
    const result = checkMessage(message, { ...config, allowedDomains: ["zalo.me"] });
    assert.ok(result);
    await moderation.onViolation(message, result);
  }
  assert.deepEqual(kicked, [{ id: MEMBER, groupId: GROUP }]);
  assert.equal(state.listViolations()[0].count, 3);
  assert.equal(sent.length, 0); // Im lặng 100%
});

test("/vipham shows 1–2 strikes to admins before a review case exists", async (t) => {
  const { state, sent, kicked, moderation } = fixture(t);
  const result = { links: [
    { url: "https://spam.site/a", hostname: "spam.site" },
    { url: "https://zalo.me/g/a", hostname: "zalo.me" },
  ] };
  for (let id = 1; id <= 2; id++) {
    await moderation.onViolation(linkMessage(id), result);
    assert.equal(state.listViolations()[0].count, id);
    assert.equal(state.listPending().length, 0);
  }
  assert.equal(sent.length, 0); // Chưa gõ lệnh thì không có tin cảnh báo tự động nào
  await moderation.handleCommand(approval("/vipham"));
  const groupList = sent.at(-1);
  assert.equal(groupList.id, GROUP);
  assert.equal(groupList.text.msg.includes("2/3 lần"), true);
  assert.deepEqual(groupList.text.mentions, [{
    pos: groupList.text.msg.indexOf("@Người gửi"), uid: MEMBER, len: "@Người gửi".length,
  }]);
  await moderation.handleCommand(approval("/vipham", MEMBER));
  assert.equal(sent.at(-1).text.includes("Chỉ QTV"), true);
  assert.equal(kicked.length, 0);
  assert.equal(state.listViolations()[0].count, 2);
});

test("image-only moderation does not create a link strike or kick case", async (t) => {
  const { state, kicked, moderation } = fixture(t);
  await moderation.onViolation(linkMessage("photo-1"), { links: [], image: true });
  assert.equal(state.listViolations().length, 0);
  assert.equal(state.listPending().length, 0);
  assert.equal(kicked.length, 0);
});

test("/vipham via private message shows counts without disclosing other groups", async (t) => {
  const { sent, moderation } = fixture(t);
  await moderation.onViolation(linkMessage(1), { links: [{ url: "https://spam.site/a" }] });
  await moderation.handleCommand({ type: 0, isSelf: false, threadId: ADMIN, data: { uidFrom: ADMIN, content: "/vipham" } });
  const privateList = sent.findLast((item) => item.id === ADMIN && typeof item.text === "string" && item.text.includes("1/3 lần"));
  assert.ok(privateList);
  assert.equal(privateList.text.includes("@Người gửi"), true);
});

test("configured violation window is shown and old strikes leave the list", async (t) => {
  const { sent, moderation } = fixture(t, { violationWindowHours: 12 });
  await moderation.onViolation(linkMessage(1), { links: [{ url: "https://spam.site/a" }] });
  await moderation.handleCommand(approval("/vipham"));
  assert.equal(sent.at(-1).text.msg.includes("1/3 lần trong 12 giờ"), true);

  const directory = mkdtempSync(join(tmpdir(), "zalo-link-guard-window-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let time = 1_000_000_000;
  const state = new ModerationState(join(directory, "state.json"), { now: () => time, windowHours: 1 });
  state.recordViolation({ groupId: GROUP, userId: MEMBER, messageId: "old", links: [{ url: "https://spam.site/a" }] });
  time += 30 * 60 * 1000;
  state.recordViolation({ groupId: GROUP, userId: MEMBER, messageId: "new", links: [{ url: "https://spam.site/a" }] });
  assert.equal(state.listViolations()[0].count, 2);
  time += 31 * 60 * 1000;
  assert.equal(state.listViolations()[0].count, 1);
});

test("old pending cases use the current group name for a real mention", async (t) => {
  const { api, state, sent, moderation } = fixture(t);
  const otherMember = "900005";
  for (let id = 1; id <= 4; id++) {
    state.recordViolation({ groupId: GROUP, userId: MEMBER, messageId: String(id), links: [{ url: "spam.site" }] });
    state.recordViolation({ groupId: GROUP, userId: otherMember, messageId: `other-${id}`, links: [{ url: "spam.site" }] });
  }
  api.getGroupInfo = async (id) => ({ gridInfoMap: { [id]: {
    creatorId: OWNER, adminIds: [BOT, ADMIN], currentMems: [
      { id: MEMBER, dName: "Tên mới" }, { id: otherMember, dName: "Người thứ hai" },
    ],
  } } });
  await moderation.handleCommand(approval("/vipham"));
  const list = sent.at(-1);
  assert.equal(list.text.msg.includes("@Tên mới"), true);
  assert.deepEqual(list.text.mentions, [
    { pos: list.text.msg.indexOf("@Tên mới"), uid: MEMBER, len: "@Tên mới".length },
    { pos: list.text.msg.indexOf("@Người thứ hai"), uid: otherMember, len: "@Người thứ hai".length },
  ]);
});

test("manual /kick requires one real tag and a current group admin", async (t) => {
  const { state, kicked, moderation } = fixture(t);
  assert.equal(parseManualKickTarget(manualKick()), MEMBER);
  assert.equal(parseManualKickTarget(manualKick(ADMIN, [{ uid: "-1", pos: 6, len: 7, type: 1 }])), null);
  assert.equal(parseManualKickTarget(manualKick(ADMIN, [
    { uid: MEMBER, pos: 6, len: 7, type: 0 }, { uid: OWNER, pos: 6, len: 7, type: 0 },
  ])), null);
  await moderation.handleCommand(manualKick(MEMBER));
  assert.equal(kicked.length, 0);
  await moderation.handleCommand(manualKick(ADMIN, [{ uid: OWNER, pos: 6, len: 7, type: 0 }]));
  assert.equal(kicked.length, 0);
  for (let id = 1; id <= 4; id++) state.recordViolation({ groupId: GROUP, userId: MEMBER, messageId: String(id), links: [{ url: "spam.site" }] });
  await moderation.handleCommand(manualKick());
  assert.deepEqual(kicked, [{ id: MEMBER, groupId: GROUP }]);
  assert.equal(state.listPending().length, 0);
});

test("dry run never kicks for approval or manual command", async (t) => {
  const { state, kicked, moderation } = fixture(t, { dryRun: true });
  await moderation.onViolation(linkMessage("dry-run"), { links: [{ url: "https://spam.site/a" }] });
  assert.equal(state.data.incidents.length, 0);
  assert.equal(state.listViolations().length, 0);
  const item = state.recordViolation({ groupId: GROUP, userId: MEMBER, messageId: "1", links: [{ url: "spam.site" }] });
  for (let id = 2; id <= 4; id++) state.recordViolation({ groupId: GROUP, userId: MEMBER, messageId: String(id), links: [{ url: "spam.site" }] });
  const caseId = state.listPending()[0].id;
  assert.equal(item.newCase, false);
  await moderation.handleCommand(approval(`/duyetkick ${caseId}`));
  await moderation.handleCommand(manualKick());
  assert.equal(kicked.length, 0);
  assert.equal(state.getCase(caseId).status, "pending");
});

test("rejection resets strikes and leaves the member in the group", async (t) => {
  const { state, kicked, moderation } = fixture(t);
  for (let id = 1; id <= 4; id++) state.recordViolation({ groupId: GROUP, userId: MEMBER, messageId: String(id), links: [{ url: "spam.site" }] });
  const caseId = state.listPending()[0].id;
  await moderation.handleCommand(approval(`/tuchoikick ${caseId}`));
  assert.equal(state.getCase(caseId).status, "rejected");
  assert.equal(state.data.incidents.length, 0);
  assert.equal(state.listViolations().length, 0);
  assert.equal(kicked.length, 0);
});

test("two simultaneous approvals send only one kick request", async (t) => {
  const { state, kicked, moderation } = fixture(t);
  for (let id = 1; id <= 4; id++) state.recordViolation({ groupId: GROUP, userId: MEMBER, messageId: String(id), links: [{ url: "spam.site" }] });
  const caseId = state.listPending()[0].id;
  await Promise.all([
    moderation.handleCommand(approval(`/duyetkick ${caseId}`)),
    moderation.handleCommand(approval(`/duyetkick ${caseId}`)),
  ]);
  assert.equal(kicked.length, 1);
});

test("failed Zalo kick leaves the case pending for review", async (t) => {
  const { api, state, moderation } = fixture(t);
  api.removeUserFromGroup = async () => ({ errorMembers: [MEMBER] });
  for (let id = 1; id <= 4; id++) state.recordViolation({ groupId: GROUP, userId: MEMBER, messageId: String(id), links: [{ url: "spam.site" }] });
  const caseId = state.listPending()[0].id;
  await moderation.handleCommand(approval(`/duyetkick ${caseId}`));
  assert.equal(state.getCase(caseId).status, "pending");
});

test("a target promoted to admin cannot be kicked from an older case", async (t) => {
  const { api, state, kicked, moderation } = fixture(t);
  for (let id = 1; id <= 4; id++) state.recordViolation({ groupId: GROUP, userId: MEMBER, messageId: String(id), links: [{ url: "spam.site" }] });
  const caseId = state.listPending()[0].id;
  api.getGroupInfo = async (id) => ({ gridInfoMap: { [id]: { creatorId: OWNER, adminIds: [BOT, ADMIN, MEMBER] } } });
  await moderation.handleCommand(approval(`/duyetkick ${caseId}`));
  assert.equal(kicked.length, 0);
  assert.equal(state.getCase(caseId).status, "pending");
});

test("expired cases are never approved", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "zalo-link-guard-expiry-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let time = 1_000_000_000;
  const state = new ModerationState(join(directory, "state.json"), { now: () => time });
  for (let id = 1; id <= 4; id++) state.recordViolation({ groupId: GROUP, userId: MEMBER, messageId: String(id), links: [{ url: "spam.site" }] });
  const caseId = state.listPending()[0].id;
  time += 25 * 60 * 60 * 1000;
  assert.equal(state.getCase(caseId).status, "expired");
  assert.equal(state.listPending().length, 0);
});

test("manual kick stops before the API call if intent cannot be saved", async (t) => {
  const { state, kicked, moderation } = fixture(t);
  state.startManualKick = () => { throw new Error("Disk unavailable"); };
  await moderation.handleCommand(manualKick());
  assert.equal(kicked.length, 0);
});

test("manual kick waits for durable storage before calling Zalo", async (t) => {
  const { state, kicked, sent, moderation } = fixture(t);
  state.saveHook = async () => { throw new Error("Database unavailable"); };
  await moderation.handleCommand(manualKick());
  assert.equal(kicked.length, 0);
  assert.match(sent.at(-1).text, /Database unavailable/);
});

test("/tha clears strikes for a tagged member", async (t) => {
  const { state, sent, moderation } = fixture(t);
  for (let id = 1; id <= 2; id++) {
    state.recordViolation({ groupId: GROUP, userId: MEMBER, messageId: String(id), links: [{ url: "spam.site" }] });
  }
  assert.equal(state.listViolations()[0].count, 2);
  await moderation.handleCommand(manualTha(MEMBER)); // Member cannot clear
  assert.equal(state.listViolations()[0].count, 2);
  await moderation.handleCommand(manualTha(ADMIN)); // Admin clears
  assert.equal(state.listViolations().length, 0);
  assert.match(sent.at(-1).text, /Đã xóa lịch sử vi phạm/);
});

test("/status and /help commands respond with bot information and guide", async (t) => {
  const { sent, moderation } = fixture(t);
  await moderation.handleCommand(approval("/status"));
  assert.match(sent.at(-1).text, /ZALO LINK GUARD BOT/);
  await moderation.handleCommand(approval("/help"));
  assert.match(sent.at(-1).text, /CÁC LỆNH QUẢN TRỊ VIÊN/);
});

test("reply does not fall back to DM when group send throws", async (t) => {
  const { api, sent, moderation } = fixture(t);
  api.sendMessage = async (text, id, type) => {
    if (type === 1) throw new Error("Không thể nhận tin nhắn từ bạn.");
    sent.push({ text, id, type });
  };
  await moderation.handleCommand({
    type: 1, isSelf: false, threadId: GROUP,
    data: { uidFrom: ADMIN, content: "/status" },
  });
  assert.equal(sent.length, 0); // Không gửi DM riêng cho thành viên khi lỗi
});

test("/tatbot and /batbot toggle group moderation status", async (t) => {
  const { state, sent, moderation } = fixture(t);

  // Ordinary member cannot toggle
  await moderation.handleCommand(approval("/tatbot", MEMBER));
  assert.equal(state.isGroupDisabled(GROUP), false);
  assert.match(sent.at(-1).text, /Chỉ QTV nhóm mới có quyền tắt bot/);

  // Admin toggles OFF
  await moderation.handleCommand(approval("/tatbot", ADMIN));
  assert.equal(state.isGroupDisabled(GROUP), true);
  assert.match(sent.at(-1).text, /Đã TẠM DỪNG bảo vệ/);

  // Status shows paused
  await moderation.handleCommand(approval("/status", ADMIN));
  assert.match(sent.at(-1).text, /ĐANG TẮT/);

  // Admin toggles ON
  await moderation.handleCommand(approval("/batbot", ADMIN));
  assert.equal(state.isGroupDisabled(GROUP), false);
  assert.match(sent.at(-1).text, /Đã KÍCH HOẠT LẠI bảo vệ/);

  // Status shows active
  await moderation.handleCommand(approval("/status", ADMIN));
  assert.match(sent.at(-1).text, /ĐANG BẬT/);
});

test("config.adminOnly restricts AI in group to admins and operators", async (t) => {
  const aiService = new AIService({ apiKey: "test-key" });
  aiService.ask = async (prompt) => `AI: ${prompt}`;
  const { sent, moderation } = fixture(t, { aiService, adminOnly: true });

  await moderation.handleCommand(approval("/ai test câu hỏi", MEMBER));
  assert.match(sent.at(-1).text, /CHỈ QUẢN TRỊ VIÊN mới được trò chuyện/);

  await moderation.handleCommand({
    type: 1, isSelf: false, threadId: GROUP,
    data: { uidFrom: MEMBER, content: "@Bot alo", mentions: [{ uid: BOT, pos: 0, len: 4, type: 0 }] },
  });
  assert.match(sent.at(-1).text, /CHỈ QUẢN TRỊ VIÊN mới được trò chuyện/);

  await moderation.handleCommand(approval("/ai câu hỏi từ admin", ADMIN));
  assert.equal(sent.at(-1).text, "AI: câu hỏi từ admin");
});

test("/ai command provides syntax guide and config guidance", async (t) => {
  const aiService = new AIService({ apiKey: "" });
  const { sent, moderation } = fixture(t, { aiService });

  // Empty prompt
  await moderation.handleCommand(approval("/ai"));
  assert.match(sent.at(-1).text, /Cú pháp: \/ai <câu hỏi của bạn>/);

  // Unconfigured API key
  await moderation.handleCommand(approval("/ai hôm nay trời đẹp không?"));
  assert.match(sent.at(-1).text, /chưa được kích hoạt/);
});

test("/ai command answers questions and enforces cooldown", async (t) => {
  const aiService = new AIService({ apiKey: "test-key" });
  aiService.ask = async (prompt) => `Gemini trả lời cho: ${prompt}`;
  const { sent, moderation } = fixture(t, { aiService });

  // Normal question
  await moderation.handleCommand(approval("/ai thời tiết hôm nay thế nào?", MEMBER));
  assert.equal(sent.at(-1).text, "Gemini trả lời cho: thời tiết hôm nay thế nào?");

  // Rapid question within cooldown
  await moderation.handleCommand(approval("/ai câu hỏi tiếp theo?", MEMBER));
  assert.match(sent.at(-1).text, /Bạn hỏi nhanh quá/);
});

test("AIService handles Gemini API failure gracefully", async (t) => {
  const service = new AIService({ apiKey: "test-key" });
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => ({
    ok: false,
    status: 500,
    json: async () => ({ error: { message: "Internal error" } }),
  });

  try {
    const res = await service.ask("test query");
    assert.match(res, /AI đang bận một chút/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("tagging @Bot in group triggers AI assistant", async (t) => {
  const aiService = new AIService({ apiKey: "sk-test-key-123456" });
  aiService.ask = async (prompt) => `Trợ lý AI trả lời: ${prompt}`;
  const { sent, moderation } = fixture(t, { aiService });

  // Tag bot without prompt
  await moderation.handleCommand({
    type: 1, isSelf: false, threadId: GROUP,
    data: { uidFrom: MEMBER, content: "@Bot", mentions: [{ uid: BOT, pos: 0, len: 4, type: 0 }] },
  });
  assert.match(sent.at(-1).text, /Chào bạn! Bạn có thể hỏi mình bất cứ điều gì/);

  // Tag bot with question
  await moderation.handleCommand({
    type: 1, isSelf: false, threadId: GROUP,
    data: { uidFrom: MEMBER, content: "@Bot ai là người phát minh máy tính?", mentions: [{ uid: BOT, pos: 0, len: 4, type: 0 }] },
  });
  assert.match(sent.at(-1).text, /Trợ lý AI trả lời: ai là người phát minh máy tính\?/);
});

test("direct message (DM) to bot only calls AI for authorized users", async (t) => {
  const aiService = new AIService({ apiKey: "sk-test-key-123456" });
  aiService.ask = async (prompt) => `DM AI: ${prompt}`;
  const { sent, moderation } = fixture(t, { aiService, aiDmUserIds: [ADMIN] });

  // 1. Unauthorized member sends regular DM -> completely ignored
  await moderation.handleCommand({
    type: 0, isSelf: false, threadId: MEMBER,
    data: { uidFrom: MEMBER, content: "Xin chào bot" },
  });
  assert.equal(sent.length, 0);

  // 2. Unauthorized member sends /ai command in DM -> gets locked message
  await moderation.handleCommand({
    type: 0, isSelf: false, threadId: MEMBER,
    data: { uidFrom: MEMBER, content: "/ai bạn là ai?" },
  });
  assert.match(sent.at(-1).text, /chỉ mở cho Quản trị viên điều hành/);

  // 3. Authorized user (ADMIN in aiDmUserIds) sends regular DM -> calls AI
  await moderation.handleCommand({
    type: 0, isSelf: false, threadId: ADMIN,
    data: { uidFrom: ADMIN, content: "Xin chào bot" },
  });
  assert.equal(sent.at(-1).text, "DM AI: Xin chào bot");
});

test("getCommandText handles isSelf safely for slash commands, locket gold, and object captions", () => {
  // Plain prose with isSelf=true must be ignored to avoid self-loops
  assert.equal(getCommandText({ isSelf: true, data: { content: "Xin chào mọi người" } }), "");
  assert.equal(getCommandText({ isSelf: true, data: { content: "locket gold" } }), "locket gold");
  assert.equal(getCommandText({ isSelf: true, data: { content: "locketgold" } }), "locketgold");
  assert.equal(getCommandText({ isSelf: true, data: { content: "/upvideo" } }), "/upvideo");
  assert.equal(
    getCommandText({ isSelf: true, data: { content: { description: "/upvideo", href: "https://cdn.example/v.mp4" } } }),
    "/upvideo",
  );
  assert.equal(
    getCommandText({ isSelf: true, data: { content: JSON.stringify({ caption: "locket gold" }) } }),
    "locket gold",
  );
});

test("extractVideoDetailsFromMessage scans message.data and quote.attach skipping thumbnails", () => {
  const details = extractVideoDetailsFromMessage({
    data: {
      content: "/upvideo",
      quote: {
        attach: JSON.stringify({
          thumbUrl: "https://cdn.example/thumb.jpg",
          href: "https://cdn.example/preview.png",
          hdUrl: "https://cdn.example/video-hd.mp4",
          duration: 42,
          width: 720,
          height: 1280,
        }),
      },
    },
  });
  assert.deepEqual(details, {
    videoUrl: "https://cdn.example/video-hd.mp4",
    thumbnailUrl: "https://cdn.example/thumb.jpg",
    duration: 42,
    width: 720,
    height: 1280,
  });
});

test("locket gold triggers send video file and fall back to sendVideo or URL", async (t) => {
  const { api, state, sent, sentVideos, moderation, directory } = fixture(t, {
    trustedUserIds: [OWNER],
  });

  // 1. When local video file exists and mode is "file", sends attachment
  const localVideo = join(directory, "sample.mp4");
  writeFileSync(localVideo, "fake-mp4-bytes");
  state.setVideoPath(localVideo);

  await moderation.handleCommand({
    type: 1, isSelf: false, threadId: GROUP,
    data: { uidFrom: MEMBER, content: "locket gold" },
  });
  assert.equal(sent.at(-1).text.attachments[0], localVideo);

  // 2. Also works with /locketgold, /locket, and isSelf=true
  await moderation.handleCommand({
    type: 0, isSelf: true, threadId: OWNER,
    data: { uidFrom: BOT, content: "/locket" },
  });
  assert.equal(sent.at(-1).text.attachments[0], localVideo);

  // 3. Fallback to api.sendVideo when attachment send fails and meta.source === "zalo" with valid videoUrl
  state.setVideoMeta({
    source: "zalo",
    size: 0,
    updatedAt: 123,
    videoUrl: "https://cdn.example/guide.mp4",
    thumbnailUrl: "https://cdn.example/thumb.jpg",
    duration: 15,
    width: 720,
    height: 1280,
  });
  const origSendMessage = api.sendMessage;
  api.sendMessage = async (payload, id, type) => {
    if (typeof payload === "object" && payload.attachments) {
      throw new Error("attachment upload failed");
    }
    return origSendMessage(payload, id, type);
  };

  await moderation.handleCommand({
    type: 1, isSelf: false, threadId: GROUP,
    data: { uidFrom: MEMBER, content: "/locketgold" },
  });
  assert.equal(sentVideos.at(-1).payload.videoUrl, "https://cdn.example/guide.mp4");
  assert.equal(sentVideos.at(-1).payload.thumbnailUrl, "https://cdn.example/thumb.jpg");

  // 4. Final fallback to text URL when sendVideo also fails
  api.sendVideo = async () => { throw new Error("sendVideo unsupported"); };
  state.setVideoMode("url");
  state.setVideoUrl("https://cdn.example/fallback-link");
  await moderation.handleCommand({
    type: 1, isSelf: false, threadId: GROUP,
    data: { uidFrom: MEMBER, content: "locketgold" },
  });
  assert.match(sent.at(-1).text, /https:\/\/cdn\.example\/fallback-link/);
});

test("/upvideo and /upload flows: auth, attachment/quote download, HTML fallback, and default reset", async (t) => {
  const { state, sent, moderation, assetsDir } = fixture(t, {
    trustedUserIds: [OWNER],
  });

  // 1. Non-operator blocked
  await moderation.handleCommand(approval("/upload", MEMBER));
  assert.match(sent.at(-1).text, /Chỉ Chủ sở hữu bot/);
  await moderation.handleCommand(approval("/upvideo", MEMBER));
  assert.match(sent.at(-1).text, /Chỉ Chủ sở hữu bot/);

  // 2. /upload returns public upload URL
  await moderation.handleCommand(approval("/upload", OWNER));
  assert.match(sent.at(-1).text, new RegExp(`${DEFAULT_RENDER_URL.replace(/\./g, "\\.")}/upload`));

  // 3. /upvideo without args shows status & guide
  await moderation.handleCommand(approval("/upvideo", OWNER));
  assert.match(sent.at(-1).text, /CÁCH CẬP NHẬT VIDEO HƯỚNG DẪN LOCKET GOLD/);
  assert.match(sent.at(-1).text, /\/upload/);

  // 4. /upvideo via quote.attach with isSelf=true downloads mp4 into isolated assetsDir
  const origFetch = globalThis.fetch;
  t.after(() => { globalThis.fetch = origFetch; });

  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => "video/mp4" },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from("VALID_MP4_DATA"));
        controller.close();
      },
    }),
  });

  await moderation.handleCommand({
    type: 1,
    isSelf: true,
    threadId: GROUP,
    data: {
      uidFrom: BOT,
      content: { description: "/upvideo" },
      quote: {
        attach: JSON.stringify({
          thumbUrl: "https://cdn.example/thumb.jpg",
          videoUrl: "https://cdn.example/new-guide.mp4",
          duration: 30,
        }),
      },
    },
  });

  const expectedVideoPath = join(assetsDir, "locket-video.mp4");
  assert.equal(existsSync(expectedVideoPath), true);
  assert.equal(readFileSync(expectedVideoPath, "utf8"), "VALID_MP4_DATA");
  assert.equal(state.getVideoMode(), "file");
  assert.equal(state.getVideoPath(assetsDir), expectedVideoPath);
  assert.match(sent.at(-1).text, /ĐÃ TẢI VÀ CẬP NHẬT VIDEO MỚI THÀNH CÔNG/);

  // 5. /upvideo with HTML URL fails download, preserves existing file, switches to url mode
  globalThis.fetch = async () => ({
    ok: true,
    status: 200,
    headers: { get: () => "text/html; charset=utf-8" },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(Buffer.from("<!DOCTYPE html><html></html>"));
        controller.close();
      },
    }),
  });

  await moderation.handleCommand(approval("/upvideo https://youtube.com/watch?v=123", OWNER));
  assert.equal(readFileSync(expectedVideoPath, "utf8"), "VALID_MP4_DATA"); // Not overwritten!
  assert.equal(state.getVideoMode(), "url");
  assert.equal(state.getVideoUrl(), "https://youtube.com/watch?v=123");
  assert.match(sent.at(-1).text, /Bot đã chuyển sang lưu làm link video xem online/);

  // 6. /upvideo default resets video state
  await moderation.handleCommand(approval("/upvideo default", OWNER));
  assert.equal(state.getVideoMode(), "file");
  assert.equal(state.getVideoUrl(), `${DEFAULT_RENDER_URL}/download/video`);
  assert.equal(state.getVideoMeta(), null);
  assert.match(sent.at(-1).text, /ĐÃ ĐẶT LẠI VIDEO VỀ MẶC ĐỊNH/);
});

test("inactive stranger group is completely ignored until owner activates it via /batbot", async (t) => {
  const aiService = new AIService({ apiKey: "test-key" });
  aiService.ask = async (prompt) => `AI: ${prompt}`;
  const STRANGER_GROUP = "888888";
  const { state, sent, moderation } = fixture(t, {
    aiService,
    groupIds: [GROUP],
    trustedUserIds: [OWNER],
  });

  const initialSentCount = sent.length;

  // 1. Member in stranger group tags bot or calls /ai -> COMPLETELY IGNORED (0 replies)
  const ignoredCmd = await moderation.handleCommand({
    type: 1, isSelf: false, threadId: STRANGER_GROUP,
    data: { uidFrom: MEMBER, content: "@Bot xin chào", mentions: [{ uid: BOT, pos: 0, len: 4, type: 0 }] },
  });
  assert.equal(ignoredCmd, false);
  assert.equal(sent.length, initialSentCount);

  // 2. Regular admin in stranger group tries /status -> COMPLETELY IGNORED
  const ignoredAdmin = await moderation.handleCommand({
    type: 1, isSelf: false, threadId: STRANGER_GROUP,
    data: { uidFrom: ADMIN, content: "/status" },
  });
  assert.equal(ignoredAdmin, false);
  assert.equal(sent.length, initialSentCount);

  // 3. Owner issues /batbot in stranger group -> ACTIVATES group!
  const activated = await moderation.handleCommand({
    type: 1, isSelf: false, threadId: STRANGER_GROUP,
    data: { uidFrom: OWNER, content: "/batbot" },
  });
  assert.equal(activated, true);
  assert.match(sent.at(-1).text, /Đã KÍCH HOẠT LẠI bảo vệ nhóm 888888/);
  assert.equal(state.isGroupActive(STRANGER_GROUP), true);

  // 4. Now member in stranger group can ask AI!
  await moderation.handleCommand({
    type: 1, isSelf: false, threadId: STRANGER_GROUP,
    data: { uidFrom: MEMBER, content: "@Bot chào bạn", mentions: [{ uid: BOT, pos: 0, len: 4, type: 0 }] },
  });
  assert.equal(sent.at(-1).text, "AI: chào bạn");
});

test("/upvideo rejects invalid non-URL argument without overwriting video state", async (t) => {
  const { state, sent, moderation } = fixture(t, { trustedUserIds: [OWNER] });
  state.setVideoMode("url");
  state.setVideoUrl("https://cdn.example/keep-me.mp4");

  await moderation.handleCommand(approval("/upvideo abc", OWNER));
  assert.match(sent.at(-1).text, /Link video không hợp lệ/);
  assert.equal(state.getVideoMode(), "url");
  assert.equal(state.getVideoUrl(), "https://cdn.example/keep-me.mp4");
});

test("sendLocketVideo with videoMode=url and source=url never calls api.sendVideo", async (t) => {
  const { state, sent, sentVideos, moderation } = fixture(t, { trustedUserIds: [OWNER] });
  state.setVideoMode("url");
  state.setVideoUrl("https://youtube.com/watch?v=dQw4w9WgXcQ");
  state.setVideoMeta({
    source: "url",
    size: 0,
    updatedAt: 456,
    videoUrl: "https://youtube.com/watch?v=dQw4w9WgXcQ",
  });

  await moderation.handleCommand({
    type: 1, isSelf: false, threadId: GROUP,
    data: { uidFrom: MEMBER, content: "locket gold" },
  });
  assert.equal(sentVideos.length, 0);
  assert.match(sent.at(-1).text, /https:\/\/youtube\.com\/watch\?v=dQw4w9WgXcQ/);
});

test("extractVideoDetailsFromMessage supports object params and nested content.params", () => {
  const detailsFromObjParams = extractVideoDetailsFromMessage({
    data: {
      content: "/upvideo",
      params: {
        videoUrl: "https://cdn.example/from-object-params.mp4",
        thumbUrl: "https://cdn.example/thumb-obj.jpg",
        duration: 18,
      },
    },
  });
  assert.deepEqual(detailsFromObjParams, {
    videoUrl: "https://cdn.example/from-object-params.mp4",
    thumbnailUrl: "https://cdn.example/thumb-obj.jpg",
    duration: 18,
  });

  const detailsFromNestedParams = extractVideoDetailsFromMessage({
    data: {
      content: {
        description: "/upvideo",
        params: JSON.stringify({
          hdUrl: "https://cdn.example/nested-hd.mp4",
          thumbnailUrl: "https://cdn.example/nested-thumb.jpg",
        }),
      },
    },
  });
  assert.deepEqual(detailsFromNestedParams, {
    videoUrl: "https://cdn.example/nested-hd.mp4",
    thumbnailUrl: "https://cdn.example/nested-thumb.jpg",
  });
});

test("/upload appends UPLOAD_TOKEN query param when configured", async (t) => {
  const origToken = process.env.UPLOAD_TOKEN;
  process.env.UPLOAD_TOKEN = "secret-token-123";
  t.after(() => {
    if (origToken === undefined) delete process.env.UPLOAD_TOKEN;
    else process.env.UPLOAD_TOKEN = origToken;
  });

  const { sent, moderation } = fixture(t, { trustedUserIds: [OWNER] });
  await moderation.handleCommand(approval("/upload", OWNER));
  assert.match(sent.at(-1).text, /\?token=secret-token-123/);
});



