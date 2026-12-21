# agent-bridge

无模型本地 Hub：经 Browse 扩展（或 CDP 直连专用 Edge profile，`driver: cdp`）驱动已登录的 hark.com / muse.ai 页面，收发消息、读转录、处理选择/审批卡，带 Web 控制台、多浏览器与多机 federation。Rust 单 exe（supervisor + hub），Windows。

安装：运行 `install.ps1`；配置见 `config.yaml.example`；控制台默认 `http://127.0.0.1:3220`。

未移植：飞书/钉钉、Firefox。历史与细节见 [docs/history.md](docs/history.md)。
