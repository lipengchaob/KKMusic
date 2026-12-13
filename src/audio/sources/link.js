/**
 * 链接播放音源（用户自定义）
 * 支持两类输入：
 *   1. 音频直链：http(s)://...mp3/m4a/flac/wav/aac/ogg —— 直接作为播放地址
 *   2. 平台分享链接：网易云 / QQ音乐 / 酷我 / 咪咕 / 千千 / 5sing 的歌曲分享链接
 *      —— 用现成库 web-music-api 解析出播放直链
 *
 * 解析后的歌曲缓存起来，播放时按 id 取回直链。
 */

const webapi = require('./webapi');
const netease = require('./netease');

const cache = new Map(); // id -> Song（含 url 直链）

const AUDIO_EXT = /\.(mp3|m4a|aac|flac|ogg|wav|opus|weba)(\?|#|$)/i;

function isAudioDirectLink(text) {
  if (!/^https?:\/\//i.test(text)) return false;
  return AUDIO_EXT.test(text);
}

function detectPlatform(text) {
  if (/music\.163\.com|163\.com\//i.test(text)) return 'netease';
  if (/y\.qq\.com|qq\.com\//i.test(text)) return 'qq';
  if (/kuwo\.cn/i.test(text)) return 'kuwo';
  if (/migu\.cn/i.test(text)) return 'migu';
  if (/91q\.com/i.test(text)) return 'qianqian';
  if (/5sing/i.test(text)) return 'fivesing';
  return null;
}

function nameFromUrl(text) {
  try {
    const u = new URL(text);
    let name = decodeURIComponent(u.pathname.split('/').pop() || '');
    name = name.replace(AUDIO_EXT, '').replace(/[_-]+/g, ' ').trim();
    return name || '网络音频';
  } catch {
    return '网络音频';
  }
}

/**
 * 解析用户粘贴的链接 -> 标准 Song（含 url 直链）
 */
async function resolveLink(input) {
  const text = String(input || '').trim();
  if (!text) throw new Error('请输入链接');

  let song;
  if (isAudioDirectLink(text)) {
    // 音频直链：直接播放
    song = {
      id: 'link:' + text,
      name: nameFromUrl(text),
      artists: '自定义链接',
      album: '',
      pic: '',
      duration: 0,
      url: text
    };
  } else {
    const platform = detectPlatform(text);
    if (!platform) {
      throw new Error('无法识别的链接。请粘贴音频直链（.mp3/.m4a 等）或网易云/QQ音乐/酷我等歌曲分享链接');
    }
    if (platform === 'netease') {
      // 网易云分享链接提取 ID，走原适配器（库的网易适配器 403）
      const id = text.match(/[?&]id=(\d+)/)?.[1] || text.match(/song\/(\d+)/)?.[1];
      if (!id) throw new Error('无法从链接中提取网易云歌曲 ID');
      const detail = await netease.getDetail(id);
      if (!detail) throw new Error('未找到该网易云歌曲');
      const url = await netease.getPlayUrl(id);
      if (!url) throw new Error('该网易云歌曲暂无可播放音源（可能是会员歌曲）');
      song = { ...detail, id: 'link:netease:' + id, url };
    } else {
      song = await webapi.resolveSharedLink(text);
    }
  }

  // 统一加 link: 前缀，确保播放时路由回本音源（平台链接返回的 id 形如 kuwo:xxx）
  if (!String(song.id).startsWith('link:')) song.id = 'link:' + song.id;
  cache.set(String(song.id), song);
  return song;
}

module.exports = {
  id: 'link',
  name: '链接播放',
  resolveLink,

  // 链接音源不做关键词搜索（界面会切成"粘贴链接"模式）
  search: async () => [],

  // 播放时按 id 取回缓存的直链
  getPlayUrl: async id => {
    const song = cache.get(String(id));
    if (song && song.url) return song.url;
    // 兼容：音频直链的 id 本身就是地址
    if (String(id).startsWith('link:http')) return String(id).slice(5);
    return null;
  },

  getLyric: async () => ({ lrc: '', trans: '' }),
  getDetail: async id => cache.get(String(id)) || null,
  recommend: async () => [],
  playlistDetail: async () => ({ name: '', songs: [] })
};
