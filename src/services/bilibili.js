import {recordFromReplay, recordFromRoom, roomFromHtml, roomFromBaseInfo} from '../domain/records.js';
import {annotate} from '../shared/errors.js';
import {gmFetch, parseBiliJson} from './gm-request.js';
import {RequestError} from './retry-request.js';

const API = 'https://api.live.bilibili.com';
const LIVE_MESSAGES = {
  '-101': '请先在这个浏览器中登录 B 站，再点击刷新。',
  100: '场次时间范围已变化或直播已结束，请刷新场次列表后重试。',
  301: '当前账号没有该主播的回放剪辑权限。',
  202: '这个场次已失效或暂时无法剪辑，请换一场重试。',
};

export function createRequest(gmRequest) {
  return async (
    url,
    {auth = false, type = 'text', range = null, signal, referer = 'https://live.bilibili.com/', onProgress} = {},
  ) => {
    signal?.throwIfAborted();
    if (auth && ![API, 'https://api.bilibili.com'].includes(new URL(url).origin)) {
      throw new Error('账号请求只能发送至 B 站直播或视频接口。');
    }
    const headers = {Referer: referer};
    if (range) headers.Range = `bytes=${range.offset}-${range.offset + range.length - 1}`;
    const response = await gmFetch(gmRequest, {
      url,
      headers,
      anonymous: !auth,
      responseType: type,
      timeout: auth ? 30000 : 180000,
      ...(auth ? {} : {idleTimeout: 20000}),
      onProgress,
      signal,
      onError: () => new RequestError('网络请求失败，请检查网络和脚本管理器的站点权限。', {retryable: true}),
      onTimeout: () => new RequestError('请求超时，请重试。', {retryable: true}),
      onAbort: () => new RequestError('网络连接已中断。', {retryable: true}),
    });
    if (response.status < 200 || response.status >= 300) {
      throw new RequestError(`请求失败（HTTP ${response.status}），请重新加载后重试。`, {
        status: response.status,
        retryable:
          response.status === 0 ||
          response.status === 408 ||
          response.status === 429 ||
          (response.status >= 500 && response.status <= 599),
      });
    }
    if (range && response.status !== 206) {
      throw new Error('视频服务器返回的数据不完整，请重试。');
    }
    return {
      data: type === 'text' ? response.responseText : response.response,
      url: response.finalUrl || url,
      headers: response.responseHeaders,
    };
  };
}

export class BiliApi {
  constructor(request) {
    this.request = request;
  }

  async get(path, params, signal, {auth = true} = {}) {
    try {
      const {data: text} = await this.request(`${API}${path}?${new URLSearchParams(params)}`, {auth, signal});
      return this.parse(text);
    } catch (error) {
      throw annotate(error, {endpoint: path, auth});
    }
  }

  parse(text) {
    return parseBiliJson(text, {messages: LIVE_MESSAGES});
  }

  async history(member, signal) {
    const records = [];
    let page = 1,
      total;
    do {
      const data = await this.get(
        '/xlive/web-room/v1/videoService/GetOtherSliceList',
        {live_uid: member.uid, time_range: 3, page, page_size: 30},
        signal,
      );
      const items = data.replay_info || [];
      records.push(...items.map(item => recordFromReplay(item, member)));
      total = data.pagination.total;
      if (!items.length) break;
      page++;
    } while (records.length < total);
    return [...new Map(records.map(record => [record.key, record])).values()].sort((a, b) => b.start - a.start);
  }

  async current(member, signal, {allowOffline = false} = {}) {
    const finish = record => {
      if (!record && !allowOffline) throw new Error('当前没有直播。可以切换到历史回放，选择已结束的场次。');
      return record;
    };
    const resolve = info => {
      if (![0, 1, 2].includes(info?.live_status)) throw new Error('直播间暂未返回场次信息。');
      if (Number(info.room_id) !== Number(member.room) && Number(info.short_id) !== Number(member.room)) {
        throw new Error('返回的直播间与当前房间不一致，请重新检查。');
      }
      if (info.live_status !== 1) return null;
      return recordFromRoom(info, member);
    };
    // Resolve by room ID so activity layouts and page redirects cannot select the stream.
    const lookup = async auth => {
      const data = await this.get(
        '/xlive/web-room/v1/index/getRoomBaseInfo',
        {room_ids: member.room, req_biz: 'web_room_componet'},
        signal,
        {auth},
      );
      signal?.throwIfAborted();
      return resolve(roomFromBaseInfo(data, member.room));
    };
    let record;
    try {
      record = await lookup(true);
    } catch (error) {
      if (signal?.aborted) throw signal.reason;
      if (error.name === 'AbortError') throw error;
      const fallbacks = [
        // Room info is public. Some accounts' cookies get a -400 that an
        // anonymous request does not, and the HTML may lack the room data.
        () => lookup(false),
        async () => {
          const {data} = await this.request(`https://live.bilibili.com/${member.room}`, {signal});
          signal?.throwIfAborted();
          return resolve(roomFromHtml(data));
        },
      ];
      let resolved = false;
      for (const fallback of fallbacks) {
        try {
          record = await fallback();
          resolved = true;
          break;
        } catch (fallbackError) {
          if (signal?.aborted) throw signal.reason;
          if (fallbackError.name === 'AbortError') throw fallbackError;
          (error.suppressed ??= []).push(fallbackError);
        }
      }
      // Preserve the actionable API error instead of replacing it with missing activity-page HTML.
      if (!resolved) throw error;
    }
    return finish(record);
  }

  async clips(record, start, end, signal) {
    const data = await this.get(
      '/xlive/web-room/v1/videoService/GetUserSliceStream',
      {
        live_uid: record.uid,
        live_key: record.key,
        start_time: Math.floor(record.start + start),
        end_time: Math.ceil(record.start + end),
      },
      signal,
    );
    const list = data.list || [];
    if (!list.length) throw new Error('B 站暂未返回这段录像，请刷新场次重试；最新片段可能还在生成。');
    return [...list].sort((a, b) => a.start_time - b.start_time).map(part => ({...part, clockComplete: start === 0}));
  }
}
