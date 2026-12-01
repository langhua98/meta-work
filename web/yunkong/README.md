# 小橘云控（网页版）

小橘推送「云控」的网页版：在浏览器里控制法莉娅（安卓被控端）/ Vania（iPhone 被控端），不用装 ipa。

**打开：https://langhua98.github.io/meta-work/web/yunkong/**

第一次打开时填：小橘云盘地址（默认 `https://node.tail823dbd.ts.net`）、`xa_` 令牌（要有写权限，在小桔云盘网页「AI 助手」里建）、配对口令（空着 = 0）。
iPhone 上可以用 Safari 的「分享 → 添加到主屏幕」，打开就和 App 一样全屏。

## 有什么

和 App 里「工具 → 云控」一样（代码是 `src/xiaoju-push/App/Remote/` 的移植）：

- **指令**：拍照、前摄拍照、录音、手电、响铃、定位、设备信息、更新到最新；更多里有查更新、模型测速、云台。回执里的照片、录音直接显示，可以下载。等回执时可以取消。
- **实时画面**：H.264（浏览器的 WebCodecs 硬件解码，iOS 16.4+ 的 Safari、新版 Chrome / Edge）或 JPEG（兼容模式），带声音同步，直播中调镜头、翻转、清晰度、画质、帧率、亮度、变焦、手电。
- **移动侦测**：开关、全部设置、框选区域、声音监听、看录好的（录像走 Hugging Face 中转边下边放，不行再从云盘下）、删除。
- **备用通道**：云盘（家里电脑）连不上时走 ntfy.sh，加密方式和 App、`scripts/遥控/遥控.py`、安卓一样。密钥在云盘正常时取一次，存在这个浏览器里。

## 和 App 不一样的地方

- 实时画面没有 Wi-Fi 直连：网页在 https 上，浏览器不让它连对方手机的 `ws://局域网地址`。顺序是 Hugging Face 中转 → 家里电脑。
- 实时画面要 xiaoju-cloud 服务端更新（见下）。服务端还是旧的时候，网页自动退回「即时信箱」一帧帧传（慢，最多 60 秒，只有画面没有声音）。
- 令牌默认只在这个标签页里有效；勾「在这台设备上记住令牌」才存进浏览器。

## 为什么能跨域调云盘

小桔云盘服务端的 `XIAOJU_CORS_ORIGINS` 里有 `https://langhua98.github.io`（云盘自己的网页就在这个域名上），
同一个域名下的 GitHub Pages（包括本仓库的 `/meta-work/`）都算同一个来源，所以普通请求（发指令、等回执、读文件）直接能用。

## 服务端要改的（实时画面）

浏览器开 WebSocket 不能加 `Authorization` 头，而且 xiaoju-cloud 用的 WebSocket 库默认只许同域名的网页连。
`xiaoju-cloud-直播通道网页版.patch` 是要给 xiaoju-cloud 打的补丁（已在本地跑过 `go test ./internal/api/`）：

1. `internal/api/agent.go`：WebSocket 握手时也认 `Sec-WebSocket-Protocol` 里 `xa_` 开头的那一项（网页用 `new WebSocket(url, ["xiaoju", "xa_…"])`）。只在握手请求里认，普通请求不认。
2. `internal/api/stream.go`：直播通道不按 Origin 拦（身份靠令牌 / 中转签名的通行证，不靠 Cookie，别的网站拿不到），并回选 `xiaoju` 子协议。家里电脑的 `/api/agent/v1/stream` 和 Hugging Face 中转的 `/live` 都走这一处。
3. `internal/api/stream_test.go`：加了跨域 + 子协议的测试。

打完要重新部署家里电脑和 Hugging Face 中转。

## 改协议

和小橘推送（`src/xiaoju-push/App/Remote/`）、安卓被控端（xiaoju-remote）、`scripts/遥控/遥控.py` 用同一套云盘信箱，改协议要几边一起改。
