# bili-xyz-relay

极简中转服务，用于在非 Cloudflare 出口访问 B站稍后阅读和小宇宙编辑精选。

## 背景

B站和小宇宙对 Cloudflare Workers 的出口 IP 段做了整体封锁：

| 出口 | B站 | 小宇宙 |
| --- | --- | --- |
| Cloudflare Workers (ASN 132892) | `-412 request was banned` | `403 openresty` |
| Google Cloud Run / 普通机房 | 正常 | 正常 |

因此这两条路由需要一个中转。本服务只负责「带凭据请求 + 返回结构化 JSON」，RSS 解析仍由 Cloudflare Worker 完成。

## 环境变量

| 变量 | 必需 | 说明 |
| --- | --- | --- |
| `BILIBILI_COOKIE` | B站路由必需 | 完整 cookie，含 `SESSDATA`、`bili_jct`、`DedeUserID`、`buvid3` |
| `XIAOYUZHOU_TOKEN` | 小宇宙路由必需 | `x-jike-refresh-token`（长 JWT） |
| `XIAOYUZHOU_ID` | 可选 | `x-jike-device-id`，不填用默认值 |
| `PORT` | 可选 | 默认 3000，平台通常自动注入 |

## 接口

### `GET /`

健康检查，返回凭据是否已配置（不返回凭据内容）。

### `GET /diag`

出口诊断，返回：
- `egress`：当前出口 IP 与 ASN
- `bili`：B站 nav 接口状态与登录态
- `xyz`：小宇宙首页可达性

### `GET /bilibili/watchlater/:uid`

B站稍后阅读列表。

```json
{
  "ok": true,
  "count": 49,
  "items": [
    {
      "title": "...",
      "bvid": "BV1xx411c7XX",
      "link": "https://www.bilibili.com/video/BV1xx411c7XX",
      "author": "...",
      "addAt": 1700000000,
      "progress": 0
    }
  ]
}
```

错误时返回对应 `code` 与 `hint`（区分 cookie 失效与出口被封）。

### `GET /xiaoyuzhou/picks`

小宇宙编辑精选。会先用 refresh token 换 access token，并在内存中缓存 50 分钟，避免频繁轮换。

```json
{
  "ok": true,
  "count": 15,
  "days": 5,
  "items": [
    {
      "eid": "...",
      "title": "...",
      "podcastTitle": "...",
      "commentAuthor": "推荐人",
      "commentText": "推荐理由",
      "enclosure": "音频地址"
    }
  ]
}
```

## 注意事项

**小宇宙 refresh token 会轮换。** 每次调用 `app_auth_tokens.refresh` 都会返回新的 refresh token，旧值作废。本服务在内存中缓存 access token 以减少轮换次数，但服务重启或缓存过期后仍会轮换一次。

轮换后需要更新环境变量中的 `XIAOYUZHOU_TOKEN`，否则下次刷新会失败。服务日志会输出提示：

```
[xiaoyuzhou] refresh_token 已轮换，请在环境变量中更新（新值长度 437）
```

## 本地运行

```bash
npm install
BILIBILI_COOKIE="..." XIAOYUZHOU_TOKEN="..." npm start
```

## 部署

Light Cloud 免费版：连接本仓库，平台会自动识别 Node 应用并部署。环境变量在项目设置里配置。

免费版额度 $1/月，容器按 `$0.12/小时` 计费，闲置时缩容到 0 不计费。按每天十几次请求的用量，月消耗约 $0.02。
