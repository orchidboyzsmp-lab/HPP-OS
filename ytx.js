// YouTube routes for the app (/api/ytx/*). Needs YOUTUBE_API_KEY on Render.
module.exports = function (app, nameOfToken) {
  const e = process.env;
  const KEY = (e.YOUTUBE_API_KEY || e.YT_API_KEY || e.YOUTUBE_KEY || e.GOOGLE_API_KEY || '').trim();
  const cache = new Map();
  async function yt(path, params) {
    const u = 'https://www.googleapis.com/youtube/v3/' + path + '?' + new URLSearchParams(params);
    const hit = cache.get(u);
    if (hit && Date.now() - hit.at < 30 * 60e3) return hit.j;
    const r = await fetch(u + '&key=' + encodeURIComponent(KEY));
    const j = await r.json();
    if (j.error) {
      const why = j.error.errors?.[0]?.reason || '';
      throw Object.assign(new Error(why === 'quotaExceeded' ? 'YouTube daily limit reached. Try tomorrow.' : 'YouTube: ' + j.error.message), { why });
    }
    if (cache.size > 500) cache.clear();
    cache.set(u, { at: Date.now(), j });
    return j;
  }
  const img = s => (s.thumbnails?.medium || s.thumbnails?.default || {}).url || '';
  const secs = d => { const m = /^P(?:(\d+)D)?T?(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?/.exec(d || '') || []; return (+m[1] || 0) * 86400 + (+m[2] || 0) * 3600 + (+m[3] || 0) * 60 + (+m[4] || 0); };
  const vid = v => ({ id: v.id, title: v.snippet.title, by: v.snippet.channelTitle, cid: v.snippet.channelId, av: '', t: v.snippet.publishedAt,
    views: +v.statistics?.viewCount || 0, likes: +v.statistics?.likeCount || 0, comments: +v.statistics?.commentCount || 0,
    dur: secs(v.contentDetails?.duration), live: v.snippet.liveBroadcastContent === 'live', desc: v.snippet.description });
  const part = 'snippet,statistics,contentDetails';
  const videos = async ids => ids.length ? (await yt('videos', { part, id: ids.join(',') })).items.map(vid) : [];
  const chan = c => ({ id: c.id, title: c.snippet.title, handle: c.snippet.customUrl || '', img: img(c.snippet), desc: c.snippet.description,
    joined: c.snippet.publishedAt, subs: c.statistics.hiddenSubscriberCount ? -1 : +c.statistics.subscriberCount, videos: +c.statistics.videoCount || 0,
    views: +c.statistics.viewCount || 0, banner: c.brandingSettings?.image?.bannerExternalUrl || '' });
  const channels = async q => ((await yt('channels', { part: 'snippet,statistics,brandingSettings,contentDetails', ...q })).items || []);
  const comment = (c, replies) => ({ id: c.id, by: c.snippet.authorDisplayName, img: c.snippet.authorProfileImageUrl, text: c.snippet.textOriginal, t: c.snippet.publishedAt, likes: c.snippet.likeCount, replies });
  const page = q => q.page ? { pageToken: String(q.page) } : {};
  async function search(q, extra) {
    const j = await yt('search', { part: 'snippet', maxResults: 20, regionCode: 'IN', q: String(q.q || '').slice(0, 100), type: 'video', ...page(q), ...extra });
    return { items: await videos(j.items.map(i => i.id.videoId).filter(Boolean)), next: j.nextPageToken || '' };
  }

  const routes = {
    home: async q => {
      const cat = /^\d+$/.test(q.cat) && q.cat !== '0' ? { videoCategoryId: q.cat } : {};
      const j = await yt('videos', { part, chart: 'mostPopular', regionCode: 'IN', maxResults: 24, ...cat, ...page(q) });
      return { items: j.items.map(vid), next: j.nextPageToken || '' };
    },
    search: async q => {
      const out = await search(q);
      if (!q.page) {
        const c = await yt('search', { part: 'snippet', type: 'channel', maxResults: 2, q: String(q.q || '').slice(0, 100) });
        const ids = c.items.map(i => i.id.channelId);
        out.channels = ids.length ? (await channels({ id: ids.join(',') })).map(chan) : [];
      }
      return out;
    },
    shorts: async q => { const out = await search(q, { videoDuration: 'short' }); out.items = out.items.filter(v => v.dur <= 180); return out; },
    channel: async q => {
      const [c] = await channels(q.id ? { id: q.id } : { forHandle: String(q.handle || '') });
      if (!c) return { error: 'Channel not found' };
      const j = await yt('playlistItems', { part: 'contentDetails', playlistId: c.contentDetails.relatedPlaylists.uploads, maxResults: 24, ...page(q) });
      return { channel: chan(c), items: await videos(j.items.map(i => i.contentDetails.videoId)), next: j.nextPageToken || '' };
    },
    video: async q => {
      const [v] = await videos([String(q.id || '')]);
      if (!v) return { error: 'Video not found' };
      const [c] = await channels({ id: v.cid });
      return { video: v, channel: c ? chan(c) : null };
    },
    comments: async q => {
      try {
        const j = await yt('commentThreads', { part: 'snippet', videoId: String(q.v || ''), order: q.order === 'time' ? 'time' : 'relevance', maxResults: 20, ...page(q) });
        return { items: j.items.map(i => comment(i.snippet.topLevelComment, i.snippet.totalReplyCount)), next: j.nextPageToken || '' };
      } catch (e) { if (e.why === 'commentsDisabled') return { off: true }; throw e; }
    },
    replies: async q => ({ items: (await yt('comments', { part: 'snippet', parentId: String(q.parent || ''), maxResults: 50 })).items.map(c => comment(c, 0)) })
  };

  app.get('/api/ytx/:what', async (req, res) => {
    const token = String(req.get('authorization') || '').replace(/^Bearer /, '');
    if (!nameOfToken(token)) return res.json({ error: 'Please log in to the app again' });
    if (!KEY) return res.json({ error: 'Owner: set YOUTUBE_API_KEY on Render' });
    const run = Object.hasOwn(routes, req.params.what) && routes[req.params.what];
    if (!run) return res.status(404).json({ error: 'Not found' });
    try { res.json(await run(req.query)); } catch (e) { res.json({ error: e.message }); }
  });
};
