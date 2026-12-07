import express from 'express';
import crypto from 'node:crypto';

const app = express();
const PORT = process.env.PORT || 3000;

const UA_DESKTOP =
	'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const UA_APP = 'okhttp/4.7.2';

// ---------- 凭据 ----------
const BILI_COOKIE = process.env.BILIBILI_COOKIE || '';
const XYZ_TOKEN = process.env.XIAOYUZHOU_TOKEN || '';
const XYZ_DEVICE = process.env.XIAOYUZHOU_ID || 'f5d56d9a-8530-49a4-a6d2-cfb4b7a31240';

// access_token 在内存里缓存，避免每次都 refresh（refresh 会轮换 token）
let xyzAccessToken = null;
let xyzAccessExpires = 0;

// ---------- 工具 ----------
const withTimeout = (ms) => AbortSignal.timeout(ms);

async function fetchJson(url, options = {}) {
	const resp = await fetch(url, { ...options, signal: withTimeout(options.timeout || 20000) });
	const text = await resp.text();
	let json = null;
	try {
		json = JSON.parse(text);
	} catch {
		// 非 JSON，保留原文
	}
	return { status: resp.status, json, text };
}

// ---------- 鉴权 ----------
const RELAY_KEY = (process.env.RELAY_KEY || '').trim();
const keyMatches = (a, b) =>
	crypto.timingSafeEqual(crypto.createHash('sha256').update(a).digest(), crypto.createHash('sha256').update(b).digest());

app.use((req, res, next) => {
	if (req.path === '/') return next();
	if (!RELAY_KEY) return res.status(503).json({ error: '未配置 RELAY_KEY' });
	if (!keyMatches(req.get('x-relay-key') || '', RELAY_KEY)) return res.status(401).json({ error: 'unauthorized' });
	next();
});

// ---------- 健康检查 ----------
app.get('/', (req, res) => {
	res.json({
		ok: true,
		service: 'bili-xyz-relay',
		authConfigured: RELAY_KEY.length > 0,
		endpoints: ['/bilibili/watchlater/:uid', '/xiaoyuzhou/picks', '/xiaoyuzhou/podcast/:id', '/diag'],
	});
});

// ---------- 出口诊断 ----------
app.get('/diag', async (req, res) => {
	const out = { egress: null, bili: null, xyz: null };
	try {
		const r = await fetchJson('https://api.ip.sb/geoip', { headers: { 'User-Agent': UA_DESKTOP } });
		out.egress = { status: r.status, data: r.json };
	} catch (e) {
		out.egress = { error: e.message };
	}
	try {
		const r = await fetchJson('https://api.bilibili.com/x/web-interface/nav', {
			headers: {
				'User-Agent': UA_DESKTOP,
				Referer: 'https://www.bilibili.com/',
				Accept: 'application/json',
				...(BILI_COOKIE ? { Cookie: BILI_COOKIE } : {}),
			},
		});
		out.bili = {
			status: r.status,
			code: r.json?.code,
			isLogin: r.json?.data?.isLogin,
			uname: r.json?.data?.uname || null,
			cookieSent: BILI_COOKIE.length > 0,
		};
	} catch (e) {
		out.bili = { error: e.message };
	}
	try {
		const r = await fetchJson('https://www.xiaoyuzhoufm.com/', { headers: { 'User-Agent': UA_DESKTOP } });
		out.xyz = { status: r.status, len: r.text.length };
	} catch (e) {
		out.xyz = { error: e.message };
	}
	res.json(out);
});

// ---------- B站稍后阅读 ----------
app.get('/bilibili/watchlater/:uid', async (req, res) => {
	const { uid } = req.params;
	if (!/^\d+$/.test(uid)) {
		return res.status(400).json({ error: 'uid 必须是数字' });
	}
	if (!BILI_COOKIE) {
		return res.status(503).json({ error: '未配置 BILIBILI_COOKIE' });
	}

	try {
		const r = await fetchJson('https://api.bilibili.com/x/v2/history/toview', {
			headers: {
				Cookie: BILI_COOKIE,
				Referer: `https://space.bilibili.com/${uid}/`,
				'User-Agent': UA_DESKTOP,
				Accept: 'application/json',
			},
		});

		if (r.status !== 200) {
			return res.status(502).json({ error: `B站返回 HTTP ${r.status}`, raw: r.text.slice(0, 200) });
		}
		if (!r.json) {
			return res.status(502).json({ error: 'B站返回非 JSON', raw: r.text.slice(0, 200) });
		}
		if (r.json.code !== 0) {
			const hint =
				r.json.code === -101
					? 'cookie 无效或已过期'
					: r.json.code === -412
						? '出口 IP 被 B站 WAF 拦截'
						: 'B站接口错误';
			return res.status(502).json({ error: `code ${r.json.code}: ${r.json.message}`, hint, code: r.json.code });
		}

		const list = r.json.data?.list || [];
		res.json({
			ok: true,
			count: list.length,
			items: list.map((v) => ({
				title: v.title,
				bvid: v.bvid,
				aid: v.aid,
				link: v.bvid ? `https://www.bilibili.com/video/${v.bvid}` : `https://www.bilibili.com/video/av${v.aid}`,
				pic: v.pic,
				desc: v.desc,
				duration: v.duration,
				author: v.owner?.name,
				authorMid: v.owner?.mid,
				addAt: v.add_at,
				pubdate: v.pubdate,
				progress: v.progress,
			})),
		});
	} catch (e) {
		res.status(502).json({ error: '请求 B站失败: ' + e.message });
	}
});

// ---------- 小宇宙编辑精选 ----------
let xyzRefreshing = null;

async function getXyzAccessToken() {
	if (xyzAccessToken && Date.now() < xyzAccessExpires) return xyzAccessToken;
	if (!xyzRefreshing) {
		xyzRefreshing = refreshXyzAccessToken().finally(() => {
			xyzRefreshing = null;
		});
	}
	return xyzRefreshing;
}

async function refreshXyzAccessToken() {
	const r = await fetchJson('https://api.xiaoyuzhoufm.com/app_auth_tokens.refresh', {
		method: 'POST',
		headers: {
			'Content-Type': 'application/json',
			'User-Agent': UA_APP,
			applicationid: 'app.podcast.cosmos',
			'app-version': '1.6.0',
			'x-jike-device-id': XYZ_DEVICE,
			'x-jike-refresh-token': XYZ_TOKEN,
		},
		body: '{}',
	});
	if (r.status !== 200 || !r.json) {
		throw new Error(`refresh 失败 HTTP ${r.status}: ${r.text.slice(0, 120)}`);
	}
	const at = r.json['x-jike-access-token'];
	const rt = r.json['x-jike-refresh-token'];
	if (!at) throw new Error('refresh 未返回 access_token');
	xyzAccessToken = at;
	// access_token 通常 1 小时有效，保守取 50 分钟
	xyzAccessExpires = Date.now() + 50 * 60 * 1000;
	if (rt && rt !== XYZ_TOKEN) {
		console.log('[xiaoyuzhou] refresh_token 已轮换，请在环境变量中更新（新值长度 ' + rt.length + '）');
	}
	return at;
}

app.get('/xiaoyuzhou/picks', async (req, res) => {
	if (!XYZ_TOKEN) {
		return res.status(503).json({ error: '未配置 XIAOYUZHOU_TOKEN' });
	}

	try {
		const at = await getXyzAccessToken();

		const r = await fetchJson('https://api.xiaoyuzhoufm.com/v1/editor-pick/list', {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				'User-Agent': UA_APP,
				applicationid: 'app.podcast.cosmos',
				'app-version': '1.6.0',
				'x-jike-device-id': XYZ_DEVICE,
				'x-jike-access-token': at,
			},
			body: '{}',
		});

		if (r.status === 401) {
			xyzAccessToken = null;
			xyzAccessExpires = 0;
		}
		if (r.status !== 200 || !r.json) {
			return res.status(502).json({ error: `小宇宙返回 HTTP ${r.status}`, raw: r.text.slice(0, 200) });
		}

		const days = r.json.data || [];
		const picks = [];
		for (const day of days) {
			const date = day.date;
			for (const pick of day.picks || []) {
				const ep = pick.episode || {};
				const pod = ep.podcast || pick.podcast || {};
				picks.push({
					eid: ep.eid,
					title: ep.title,
					link: `https://www.xiaoyuzhoufm.com/episode/${ep.eid}`,
					podcastTitle: pod.title,
					podcastPid: pod.pid,
					author: pod.author,
					image: ep.image?.picUrl || pod.image?.picUrl || '',
					duration: ep.duration,
					pubDate: ep.pubDate,
					pickDate: date,
					commentAuthor: pick.comment?.author?.nickname || '',
					commentText: pick.comment?.text || '',
					shownotes: ep.shownotes || ep.description || '',
					enclosure: ep.enclosure?.url || '',
				});
			}
		}

		res.json({ ok: true, count: picks.length, days: days.length, items: picks });
	} catch (e) {
		res.status(502).json({ error: '请求小宇宙失败: ' + e.message });
	}
});

// ---------- 小宇宙播客页面（供 Cloudflare Worker 解析） ----------
// 只需取公开页面 HTML，页面内 __NEXT_DATA__ 含完整 podcast 数据，无需登录态。
const XYZ_ID_PATTERN = /^[a-f0-9]{24}$/;

async function fetchXyzPage(url) {
	const r = await fetch(url, {
		headers: {
			'User-Agent': UA_DESKTOP,
			Accept: 'text/html,application/xhtml+xml',
			'Accept-Language': 'zh-CN,zh;q=0.9',
		},
		redirect: 'follow',
		signal: withTimeout(15000),
	});
	const html = await r.text();
	return { status: r.status, html };
}

function extractPodcast(html) {
	const m = html.match(/<script id="__NEXT_DATA__" type="application\/json">([\s\S]*?)<\/script>/);
	if (!m) return null;
	try {
		const j = JSON.parse(m[1]);
		return j?.props?.pageProps || null;
	} catch {
		return null;
	}
}

app.get('/xiaoyuzhou/podcast/:id', async (req, res) => {
	const { id } = req.params;
	if (!XYZ_ID_PATTERN.test(id)) {
		return res.status(400).json({ ok: false, error: 'id 必须是 24 位十六进制（pid 或 eid）' });
	}

	try {
		// 先按 pid（播客）取，失败再按 eid（单集）取
		let page = await fetchXyzPage(`https://www.xiaoyuzhoufm.com/podcast/${id}`);
		let pageProps = page.status === 200 ? extractPodcast(page.html) : null;
		let usedUrl = `https://www.xiaoyuzhoufm.com/podcast/${id}`;

		if (!pageProps?.podcast) {
			const ep = await fetchXyzPage(`https://www.xiaoyuzhoufm.com/episode/${id}`);
			const epProps = ep.status === 200 ? extractPodcast(ep.html) : null;
			if (epProps?.episode?.podcast) {
				pageProps = epProps;
				usedUrl = `https://www.xiaoyuzhoufm.com/episode/${id}`;
			}
		}

		if (!pageProps?.podcast) {
			return res.status(404).json({
				ok: false,
				error: 'podcast not found',
				hint: `page returned no pageProps.podcast (podcast HTTP ${page.status})`,
			});
		}

		res.set('Cache-Control', 'public, max-age=300');
		res.json({ ok: true, source: 'xiaoyuzhou-page', url: usedUrl, pageProps });
	} catch (e) {
		res.status(502).json({ ok: false, error: '请求小宇宙页面失败: ' + e.message });
	}
});

app.listen(PORT, () => {	console.log(`  RELAY_KEY: ${RELAY_KEY ? 'set' : 'MISSING（除 / 外的端点将返回 503）'}`);
	console.log(`bili-xyz-relay listening on ${PORT}`);
	console.log(`  BILIBILI_COOKIE: ${BILI_COOKIE ? 'set (' + BILI_COOKIE.length + ' chars)' : 'MISSING'}`);
	console.log(`  XIAOYUZHOU_TOKEN: ${XYZ_TOKEN ? 'set (' + XYZ_TOKEN.length + ' chars)' : 'MISSING'}`);
});
