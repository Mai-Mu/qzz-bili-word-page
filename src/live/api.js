import { BiliApiError } from "../bili-api.js";

const LIVE_API_ORIGIN = "https://api.live.bilibili.com";
const REQUEST_TIMEOUT_MS = 20_000;

export function parseLiveRoomInput(input) {
  const value = String(input ?? "").trim();
  let id = value;
  if (!/^\d+$/.test(value)) {
    try {
      const address = /^live\.bilibili\.com\//i.test(value) ? `https://${value}` : value;
      const url = new URL(address);
      if (!["https:", "http:"].includes(url.protocol) || url.hostname !== "live.bilibili.com" ||
          url.username || url.password || url.port || !/^\/\d+\/?$/.test(url.pathname)) {
        throw new Error("Invalid room link");
      }
      id = url.pathname.replace(/\//g, "");
    } catch {
      throw new BiliApiError("invalid-input", "请输入 B 站直播间号或直播间链接。");
    }
  }
  const roomId = Number(id);
  if (!Number.isSafeInteger(roomId) || roomId <= 0) {
    throw new BiliApiError("invalid-input", "B 站直播间号无效。");
  }
  return roomId;
}

function liveError(status, biliCode, message) {
  const details = { httpStatus: status, biliCode };
  if (status === 401 || biliCode === -101) {
    return new BiliApiError("auth", "B 站登录已失效，请重新登录后再试。", details);
  }
  if (status === 429 || biliCode === -429 || biliCode === -799) {
    return new BiliApiError("rate-limit", "B 站请求过于频繁，请稍后重试直播。", details);
  }
  if (status === 412 || biliCode === -412 || biliCode === -352) {
    return new BiliApiError("blocked", "B 站拦截了直播请求，请打开 B 站直播间后再试。", details);
  }
  if ([403, 404].includes(status) || [-403, -404, 1, 60004, 19002003].includes(biliCode)) {
    return new BiliApiError("unavailable", "该直播间不存在或当前账号无法访问。", details);
  }
  const reason = typeof message === "string" && message.trim() && message.trim() !== "0"
    ? `（${message.trim()}）`
    : "";
  return new BiliApiError("api", `读取 B 站直播失败${reason}。`, details);
}

async function request(path, params, signal) {
  const url = new URL(path, LIVE_API_ORIGIN);
  for (const [name, value] of Object.entries(params)) url.searchParams.set(name, String(value));
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
  let response;
  let payload;
  try {
    response = await fetch(url, {
      credentials: "include",
      cache: "no-store",
      headers: { Accept: "application/json" },
      signal: requestSignal,
    });
    payload = await response.json();
  } catch (error) {
    signal?.throwIfAborted();
    if (timeout.aborted) throw new BiliApiError("timeout", "读取直播超时，请重试。");
    if (response && !response.ok) throw liveError(response.status, null, "");
    if (response && error instanceof SyntaxError) {
      throw new BiliApiError("bad-response", "B 站返回了无法识别的直播信息。", { httpStatus: response.status });
    }
    throw new BiliApiError("network", "无法连接 B 站直播，请检查网络后重试。");
  }
  if (!response.ok || payload?.code !== 0) {
    const code = Number.isInteger(payload?.code) ? payload.code : null;
    if (response.ok && code === null) {
      throw new BiliApiError("bad-response", "B 站返回了无法识别的直播信息。", { httpStatus: response.status });
    }
    throw liveError(response.status, code, payload?.message || payload?.msg);
  }
  return payload.data;
}

function safeImage(value) {
  if (typeof value !== "string" || !value.trim()) return "";
  try {
    const address = value.trim();
    const url = new URL(address.startsWith("//") ? `https:${address}` : address);
    if (!/^i[0-2]\.hdslb\.com$/.test(url.hostname) || !["https:", "http:"].includes(url.protocol) ||
        url.port || url.username || url.password) return "";
    url.protocol = "https:";
    return url.href;
  } catch {
    return "";
  }
}

function streamUrl(host, base, extra) {
  if (typeof host !== "string" || typeof base !== "string" || !base.startsWith("/") || base.startsWith("//")) return "";
  try {
    const origin = new URL(host);
    const knownHost = ["bilivideo.com", "bilivideo.cn"].some(domain =>
      origin.hostname === domain || origin.hostname.endsWith(`.${domain}`),
    );
    if (origin.protocol !== "https:" || !knownHost || origin.username || origin.password ||
        origin.pathname !== "/" || origin.search || origin.hash) return "";
    const url = new URL(`${base}${typeof extra === "string" ? extra : ""}`, origin);
    if (url.origin !== origin.origin || !/\.flv(?:\?|$)/i.test(url.pathname + url.search)) return "";
    return url.href;
  } catch {
    return "";
  }
}

function audioStreams(playurl) {
  const urls = [];
  for (const stream of playurl?.stream ?? []) {
    if (stream?.protocol_name !== "http_stream") continue;
    for (const format of stream.format ?? []) {
      if (format?.format_name !== "flv") continue;
      for (const codec of format.codec ?? []) {
        for (const source of codec.url_info ?? []) {
          const url = streamUrl(source?.host, codec.base_url, source?.extra);
          if (url) urls.push(url);
        }
      }
    }
  }
  return [...new Set(urls)];
}

function normalizeRoom(source) {
  const canonicalId = Number(source.room_id || source.roomid);
  const mid = Number(source.uid);
  const shortId = Number(source.short_id);
  const title = typeof source.title === "string" ? source.title : source.roomname;
  const author = typeof source.uname === "string" ? source.uname : source.nickname;
  return {
    id: canonicalId,
    shortId: Number.isSafeInteger(shortId) && shortId > 0 ? shortId : null,
    title: typeof title === "string" && title.trim() ? title : `直播间 ${canonicalId}`,
    author: typeof author === "string" ? author : "",
    authorId: Number.isSafeInteger(mid) && mid > 0 ? mid : null,
    cover: safeImage(source.cover) || safeImage(source.cover_from_user) || safeImage(source.keyframe) || safeImage(source.face),
    url: `https://live.bilibili.com/${canonicalId}`,
    liveStatus: Number(source.live_status),
  };
}

export async function getFollowedLiveRooms({ signal } = {}) {
  // The site's live navigation requests this full list with hit_ab=true.
  // rooms and list are alternate copies of the response, not separate pages.
  const data = await request("/xlive/web-ucenter/v1/xfetter/GetWebList", { hit_ab: true }, signal);
  const records = Array.isArray(data?.rooms) ? data.rooms : data?.list;
  if (!Array.isArray(records)) {
    const empty = data?.count === 0 && (data.rooms === null || data.list === null);
    if (empty) return [];
    throw new BiliApiError("bad-response", "B 站返回了无法识别的关注直播列表。");
  }

  const rooms = new Map();
  for (const source of records) {
    if (Number(source?.live_status) !== 1) continue;
    const room = normalizeRoom(source);
    if (Number.isSafeInteger(room.id) && room.id > 0) rooms.set(room.id, room);
  }
  return [...rooms.values()];
}

export async function resolveLiveRoom(input, { signal } = {}) {
  const requestedId = parseLiveRoomInput(input);
  const metadata = await request("/xlive/web-room/v1/index/getRoomBaseInfo", {
    room_ids: requestedId,
    req_biz: "web_room_componet",
  }, signal);
  const source = Object.values(metadata?.by_room_ids ?? {}).find(room =>
    Number(room?.room_id) === requestedId || Number(room?.short_id) === requestedId,
  );
  const canonicalId = Number(source?.room_id);
  if (!source || !Number.isSafeInteger(canonicalId) || canonicalId <= 0) {
    throw new BiliApiError("unavailable", "该 B 站直播间不存在。");
  }
  const room = normalizeRoom(source);
  try {
    if (Number(source.lock_status) > 0 || Number(source.hidden_status) > 0 || source.is_encrypted === true) {
      throw new BiliApiError("unavailable", "该直播间当前受到访问限制，请到 B 站查看。");
    }
    if (room.liveStatus !== 1) {
      const reason = room.liveStatus === 2 ? "该直播间正在轮播，当前无法收听纯音频直播。" : "该直播间尚未开播。";
      throw new BiliApiError("offline", reason);
    }
    const data = await request("/xlive/web-room/v2/index/getRoomPlayInfo", {
      room_id: canonicalId,
      protocol: "0,1",
      format: 0,
      codec: 0,
      qn: 10000,
      platform: "web",
      ptype: 8,
      only_audio: 1,
    }, signal);
    if (!data || ![0, 1, 2].includes(Number(data.live_status)) || Number(data.room_id) !== canonicalId) {
      throw new BiliApiError("bad-response", "B 站返回了无法识别的直播状态。");
    }
    room.liveStatus = Number(data?.live_status);
    if (room.liveStatus !== 1) throw new BiliApiError("offline", "该直播间已结束直播。");
    if (data.is_locked || data.is_hidden || (data.encrypted && !data.pwd_verified)) {
      throw new BiliApiError("unavailable", "当前账号无法访问该直播间，请到 B 站查看。");
    }
    const urls = audioStreams(data?.playurl_info?.playurl);
    if (!urls.length) throw new BiliApiError("no-audio", "该直播间当前没有可用的纯音频线路。");
    // The transport validates the FLV tracks before playing. The API's codec and
    // quality labels alone do not prove that a response contains audio only.
    return { room, urls, audioOnly: true };
  } catch (error) {
    if (error instanceof BiliApiError) error.room = room;
    throw error;
  }
}
